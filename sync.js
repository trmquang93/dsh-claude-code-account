/**
 * Claude Code account ⇄ DSH credential record sync.
 *
 * Claude Code (the CLI) owns the sign-in for an account: on macOS the OAuth
 * grant lives in the login keychain, one generic-password item per
 * `CLAUDE_CONFIG_DIR` (`Claude Code-credentials` for the default `~/.claude`,
 * `Claude Code-credentials-<sha256(dir)[:8]>` for any other directory). The
 * grant is `{ accessToken, refreshToken, expiresAt, refreshTokenExpiresAt, … }`
 * and Claude Code rotates it when the access token expires.
 *
 * DSH's pi-ai adapter reads its own copy of that grant from the credential
 * record `llm-pi-ai/<provider>` and refreshes it inside the credential store
 * when it expires. Two independent refreshers over one rotating refresh token
 * would invalidate each other, so this module keeps a single chain:
 *
 *  - the fresher valid grant wins (Claude Code's keychain, or a grant DSH
 *    already rotated), and is copied to the other side;
 *  - when neither side holds a usable access token, the grant is refreshed
 *    once over the network and written back to both the keychain and the
 *    record, so the Claude Code CLI keeps working with the same account.
 *
 * The keychain is the source of truth for *which account*: the account name
 * selects a config directory, and that directory selects the keychain item.
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Keychain service prefix Claude Code uses for its OAuth grant. */
export const KEYCHAIN_SERVICE = 'Claude Code-credentials'

/** Anthropic's OAuth token endpoint, as Claude Code and pi-ai use it. */
export const OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token'

/** Claude Code's public OAuth client id. */
export const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'

/** Built-in account names; `default` is the plain `claude auth login` directory, any other name falls back to `~/.claude-<name>`. */
export const DEFAULT_ACCOUNTS = { default: '.claude', personal: '.claude-personal' }

/** pi-ai provider route whose stored credential DSH reads. */
export const DEFAULT_PROVIDER = 'anthropic'

/** Refresh this long before the access token expires. */
export const DEFAULT_REFRESH_LEAD_MS = 10 * 60 * 1000

/** How often the mounted plugin re-checks the grant. */
export const DEFAULT_INTERVAL_MS = 5 * 60 * 1000

/** pi-ai stores OAuth grants this long before the real expiry. */
const EXPIRY_MARGIN_MS = 5 * 60 * 1000

const KEYCHAIN_TIMEOUT_MS = 15_000
const REFRESH_TIMEOUT_MS = 30_000
const CLAUDE_STATUS_TIMEOUT_MS = 15_000

/**
 * Resolve user configuration into the fields the sync works with.
 * @param {object} [config] - plugin configuration.
 * @param {string} [home] - home directory, injectable for tests.
 * @returns {{account: string, configDir: string, keychainService: string,
 *   provider: string, refreshLeadMs: number, intervalMs: number,
 *   writeBack: boolean, claudeCommand: string, accounts: Record<string, string>}}
 */
export function normalizeConfig(config = {}, home = homedir()) {
  const accounts = { ...DEFAULT_ACCOUNTS, ...(config.accounts ?? {}) }
  const account = typeof config.account === 'string' && config.account.trim() !== ''
    ? config.account.trim()
    : 'default'
  const configDir = typeof config.configDir === 'string' && config.configDir.trim() !== ''
    ? config.configDir.trim()
    : configDirFor(account, accounts, home)
  const provider = typeof config.provider === 'string' && config.provider.trim() !== ''
    ? config.provider.trim()
    : DEFAULT_PROVIDER
  const refreshLeadMs = positiveInteger(config.refreshLeadMs, DEFAULT_REFRESH_LEAD_MS)
  const intervalMs = positiveInteger(config.intervalMs, DEFAULT_INTERVAL_MS)
  return {
    account,
    configDir,
    keychainService: keychainServiceFor(configDir, home),
    provider,
    refreshLeadMs,
    intervalMs,
    writeBack: config.writeBack !== false,
    claudeCommand: typeof config.claudeCommand === 'string' && config.claudeCommand.trim() !== ''
      ? config.claudeCommand.trim()
      : 'claude',
    accounts,
  }
}

/** Account names that map to `~/.claude-<name>` without being listed in `accounts`. */
export const ACCOUNT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

/**
 * Map an account name to the Claude Code config directory it uses.
 *
 * A name listed in `accounts` uses that directory. Any other well-formed name
 * is a new account in `~/.claude-<name>`, the directory a second
 * `CLAUDE_CONFIG_DIR` login conventionally uses, so a login can create it.
 * @param {string} account - account name (`personal`, `work`, …).
 * @param {Record<string, string>} [accounts] - name → directory suffix map.
 * @param {string} [home] - home directory.
 * @returns {string} absolute config directory.
 */
export function configDirFor(account, accounts = DEFAULT_ACCOUNTS, home = homedir()) {
  const suffix = Object.hasOwn(accounts, account) ? accounts[account] : undefined
  if (suffix === undefined) {
    if (!ACCOUNT_NAME_PATTERN.test(account)) {
      throw new Error(
        `claude-code-account: invalid account name "${account}"; use letters, digits, "-" or "_"`,
      )
    }
    return join(home, `.claude-${account}`)
  }
  if (suffix.startsWith('/') || suffix.startsWith('~')) {
    return suffix.startsWith('~') ? join(home, suffix.slice(1).replace(/^\/+/, '')) : suffix
  }
  return join(home, suffix)
}

/**
 * Keychain service name Claude Code stores the grant for one config directory under.
 *
 * The default config directory keeps the unsuffixed service; every other
 * `CLAUDE_CONFIG_DIR` gets a suffix derived from its absolute path, which is
 * how several Claude Code logins coexist in one login keychain.
 * @param {string} configDir - absolute config directory.
 * @param {string} [home] - home directory.
 * @returns {string} keychain service name.
 */
export function keychainServiceFor(configDir, home = homedir()) {
  const trimmed = configDir.replace(/\/+$/, '')
  if (trimmed === join(home, '.claude')) return KEYCHAIN_SERVICE
  const suffix = createHash('sha256').update(trimmed).digest('hex').slice(0, 8)
  return `${KEYCHAIN_SERVICE}-${suffix}`
}

/**
 * The credential record key a pi-ai provider route reads.
 * @param {string} provider - provider route id.
 * @returns {string} `<owner>/<id>` record key.
 */
export function recordKeyFor(provider) {
  return `llm-pi-ai/${provider}`
}

/**
 * Extract the OAuth grant from a Claude Code credentials document.
 * @param {unknown} doc - parsed keychain/`.credentials.json` payload.
 * @returns {{type: 'oauth', refresh: string, access: string, expires: number,
 *   refreshExpiresAt?: number, scopes?: string[], subscriptionType?: string}|undefined}
 */
export function grantFromDocument(doc) {
  const oauth = doc?.claudeAiOauth
  if (oauth === null || typeof oauth !== 'object') return undefined
  if (typeof oauth.accessToken !== 'string' || oauth.accessToken === '') return undefined
  if (typeof oauth.refreshToken !== 'string' || oauth.refreshToken === '') return undefined
  if (!Number.isFinite(oauth.expiresAt)) return undefined
  const grant = { type: 'oauth', refresh: oauth.refreshToken, access: oauth.accessToken, expires: oauth.expiresAt }
  if (Number.isFinite(oauth.refreshTokenExpiresAt)) grant.refreshExpiresAt = oauth.refreshTokenExpiresAt
  if (Array.isArray(oauth.scopes)) grant.scopes = [...oauth.scopes]
  if (typeof oauth.subscriptionType === 'string') grant.subscriptionType = oauth.subscriptionType
  return grant
}

/**
 * Whether a grant's access token is still worth using.
 * @param {object|undefined} grant - OAuth grant.
 * @param {number} nowMs - current time.
 * @param {number} leadMs - refresh lead time.
 * @returns {boolean} true when a request can rely on it.
 */
export function isUsable(grant, nowMs, leadMs) {
  return (
    grant !== undefined &&
    typeof grant.access === 'string' &&
    Number.isFinite(grant.expires) &&
    grant.expires - nowMs > leadMs
  )
}

/**
 * Pick the grant both sides should hold.
 *
 * A grant from either side wins when it is usable; the later expiry wins when
 * both are, because the later one is the one whose refresh token has not been
 * spent yet.
 * @param {{keychainGrant?: object, recordGrant?: object, nowMs: number, leadMs: number}} input
 * @returns {{grant: object, source: 'keychain'|'record'}|undefined} the chosen
 *   grant, or undefined when neither side holds a usable one.
 */
export function chooseGrant({ keychainGrant, recordGrant, nowMs, leadMs }) {
  const candidates = [
    keychainGrant === undefined ? undefined : { grant: keychainGrant, source: 'keychain' },
    recordGrant === undefined ? undefined : { grant: recordGrant, source: 'record' },
  ].filter((entry) => entry !== undefined)
  const usable = candidates.filter((entry) => isUsable(entry.grant, nowMs, leadMs))
  if (usable.length === 0) return undefined
  usable.sort((a, b) => b.grant.expires - a.grant.expires)
  return usable[0]
}

/**
 * The grant whose refresh chain is newest, for the one refresh both sides then share.
 *
 * Neither side is usable when this is asked for, so the later expiry is the
 * best evidence of which refresh token has not been spent: the fresher grant's
 * chain is the one that survives a rotation.
 * @param {{keychainGrant?: object, recordGrant?: object}} input - both sides' grants.
 * @returns {{grant: object, source: 'keychain'|'record'}|undefined} the freshest chain.
 */
export function freshestGrant({ keychainGrant, recordGrant }) {
  const candidates = [
    keychainGrant === undefined ? undefined : { grant: keychainGrant, source: 'keychain' },
    recordGrant === undefined ? undefined : { grant: recordGrant, source: 'record' },
  ].filter((entry) => entry !== undefined)
  if (candidates.length === 0) return undefined
  candidates.sort((a, b) => (b.grant.expires ?? 0) - (a.grant.expires ?? 0))
  return candidates[0]
}

/**
 * Refresh an OAuth grant at Anthropic's token endpoint.
 * @param {{grant: object, fetchImpl?: Function, nowMs: number, signal?: AbortSignal}} input
 * @returns {Promise<object>} a new grant in pi-ai's stored shape.
 */
export async function refreshGrant({ grant, fetchImpl = fetch, nowMs, signal }) {
  if (typeof grant?.refresh !== 'string' || grant.refresh === '') {
    throw new Error('claude-code-account: this account holds no refresh token to refresh with')
  }
  const response = await fetchImpl(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      client_id: OAUTH_CLIENT_ID,
      refresh_token: grant.refresh,
    }),
    signal: AbortSignal.any([...(signal === undefined ? [] : [signal]), AbortSignal.timeout(REFRESH_TIMEOUT_MS)]),
  })
  const body = await response.text()
  if (!response.ok) {
    const error = new Error(`claude-code-account: token refresh failed with HTTP ${response.status}: ${body.slice(0, 300)}`)
    error.code = 'REFRESH_FAILED'
    error.status = response.status
    throw error
  }
  let payload
  try {
    payload = JSON.parse(body)
  } catch {
    throw new Error(`claude-code-account: token refresh returned invalid JSON: ${body.slice(0, 300)}`)
  }
  if (typeof payload.access_token !== 'string' || typeof payload.refresh_token !== 'string') {
    throw new Error('claude-code-account: token refresh response is missing access_token or refresh_token')
  }
  const expiresIn = Number(payload.expires_in)
  const refreshed = {
    type: 'oauth',
    refresh: payload.refresh_token,
    access: payload.access_token,
    expires: nowMs + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 3600 * 1000) - EXPIRY_MARGIN_MS,
  }
  const refreshExpiresIn = Number(payload.refresh_token_expires_in)
  if (Number.isFinite(refreshExpiresIn) && refreshExpiresIn > 0) {
    refreshed.refreshExpiresAt = nowMs + refreshExpiresIn * 1000 - EXPIRY_MARGIN_MS
  }
  if (typeof payload.scope === 'string' && payload.scope !== '') refreshed.scopes = payload.scope.split(' ')
  if (typeof grant.subscriptionType === 'string') refreshed.subscriptionType = grant.subscriptionType
  if (Number.isFinite(grant.refreshExpiresAt) && refreshed.refreshExpiresAt === undefined) {
    refreshed.refreshExpiresAt = grant.refreshExpiresAt
  }
  return refreshed
}

/**
 * Merge a grant back into a Claude Code credentials document, preserving the
 * fields this module does not own (`mcpOAuth`, `scopes`, tier metadata, …).
 * @param {object} doc - the parsed credential document to update in place.
 * @param {object} grant - the grant to write.
 * @returns {object} the same document.
 */
export function applyGrantToDocument(doc, grant) {
  if (doc === null || typeof doc !== 'object') throw new Error('claude-code-account: credentials document is not an object')
  if (doc.claudeAiOauth === null || typeof doc.claudeAiOauth !== 'object') doc.claudeAiOauth = {}
  const oauth = doc.claudeAiOauth
  oauth.accessToken = grant.access
  oauth.refreshToken = grant.refresh
  oauth.expiresAt = grant.expires
  if (Number.isFinite(grant.refreshExpiresAt)) oauth.refreshTokenExpiresAt = grant.refreshExpiresAt
  if (Array.isArray(grant.scopes) && grant.scopes.length > 0) oauth.scopes = [...grant.scopes]
  return doc
}

/**
 * Whether the stored record already carries this grant.
 * @param {unknown} record - credential record, or undefined.
 * @param {object} grant - grant to compare.
 * @returns {boolean} true when a write would change nothing.
 */
export function recordMatches(record, grant) {
  const payload = record?.kind === 'grant' ? record.payload : undefined
  if (payload === null || typeof payload !== 'object') return false
  if (payload.type !== 'oauth') return false
  if (payload.refresh !== grant.refresh || payload.access !== grant.access || payload.expires !== grant.expires) return false
  return true
}

/**
 * Build the credential record pi-ai stores for this grant.
 * @param {object} grant - OAuth grant.
 * @returns {{kind: 'grant', payload: object}} credential record.
 */
export function recordFromGrant(grant) {
  return {
    kind: 'grant',
    payload: { type: 'oauth', refresh: grant.refresh, access: grant.access, expires: grant.expires },
  }
}

/**
 * ISO time for a millisecond timestamp, or undefined.
 * @param {number|undefined} millis - epoch milliseconds.
 * @returns {string|undefined} ISO string.
 */
function iso(millis) {
  return Number.isFinite(millis) ? new Date(millis).toISOString() : undefined
}

/**
 * Coerce an optional positive integer.
 * @param {unknown} value - candidate.
 * @param {number} fallback - default.
 * @returns {number} a positive integer.
 */
function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

/**
 * Create the sync object the plugin and the CLI both drive.
 *
 * Every side effect is injectable so the decision logic can be tested without
 * a keychain, a network, or a running DSH.
 * @param {object} options - wiring.
 * @param {object} options.config - normalized or raw plugin config.
 * @param {object|undefined} options.credentials - DSH credential service.
 * @param {Function} [options.fetchImpl] - fetch implementation.
 * @param {Function} [options.execFileImpl] - child_process.execFile implementation.
 * @param {Function} [options.now] - clock in epoch milliseconds.
 * @param {string} [options.home] - home directory.
 * @param {string} [options.user] - keychain account (login user) name.
 * @returns {object} a sync with `syncOnce()` and `status()`.
 */
export function createAccountSync(options) {
  const config = normalizeConfig(options.config ?? {}, options.home ?? homedir())
  const credentials = options.credentials
  const fetchImpl = options.fetchImpl ?? fetch
  const execFileImpl = options.execFileImpl ?? execFileAsync
  const now = options.now ?? Date.now
  const home = options.home ?? homedir()
  const user = options.user ?? process.env.USER ?? userInfo().username
  const recordKey = recordKeyFor(config.provider)
  const credentialFile = join(config.configDir, '.credentials.json')
  const state = {
    lastSyncAt: undefined,
    lastError: undefined,
    source: undefined,
    account: config.account,
    email: undefined,
    subscriptionType: undefined,
    planTier: undefined,
    loginExpiresAt: undefined,
    accessExpiresAt: undefined,
    recordConfigured: false,
    refreshedAt: undefined,
  }

  /** Run Claude Code's non-interactive auth status for account metadata (cached). */
  async function accountInfo() {
    try {
      const { stdout } = await execFileImpl(config.claudeCommand, ['auth', 'status', '--json'], {
        env: { ...process.env, CLAUDE_CONFIG_DIR: config.configDir },
        timeout: CLAUDE_STATUS_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      })
      const parsed = JSON.parse(stdout)
      state.email = typeof parsed.email === 'string' ? parsed.email : undefined
      state.subscriptionType = typeof parsed.subscriptionType === 'string' ? parsed.subscriptionType : state.subscriptionType
      state.planTier = typeof parsed.planTier === 'string' ? parsed.planTier : state.planTier
      state.loginExpiresAt = typeof parsed.loginExpiresAt === 'string' ? parsed.loginExpiresAt : state.loginExpiresAt
    } catch {
      // Metadata is a nicety; a missing CLI must not stop credential sync.
    }
  }

  /**
   * Read the Claude Code credential document for this account.
   * @returns {Promise<{doc: object, origin: 'keychain'|'file'}|undefined>} document.
   */
  async function readClaudeCodeDocument() {
    try {
      const { stdout } = await execFileImpl(
        'security',
        ['find-generic-password', '-s', config.keychainService, '-a', user, '-w'],
        { timeout: KEYCHAIN_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      )
      return { doc: JSON.parse(stdout), origin: 'keychain' }
    } catch (keychainError) {
      try {
        const text = await readFile(credentialFile, 'utf8')
        return { doc: JSON.parse(text), origin: 'file' }
      } catch {
        return undefined
      }
    }
  }

  /** Write a Claude Code credential document back so the CLI keeps working. */
  async function writeClaudeCodeDocument(doc, origin) {
    if (!config.writeBack) return
    const text = JSON.stringify(doc)
    if (origin === 'file') {
      await writeFile(credentialFile, text, { mode: 0o600 })
      return
    }
    await execFileImpl(
      'security',
      ['add-generic-password', '-U', '-s', config.keychainService, '-a', user, '-w', text],
      { timeout: KEYCHAIN_TIMEOUT_MS },
    )
  }

  /** Read DSH's stored credential record for the provider route. */
  async function readRecord() {
    if (credentials === undefined) return undefined
    return credentials.readRecord(recordKey)
  }

  /** Store a grant in DSH's credential record when it changed. */
  async function writeRecord(grant) {
    if (credentials === undefined) {
      throw new Error(
        'claude-code-account: this composition mounts no credentials service; mount @deepseek-ai/dsh-credentials-local to store the account credential',
      )
    }
    await credentials.modifyRecord(recordKey, async (current) => {
      return recordMatches(current, grant) ? undefined : recordFromGrant(grant)
    })
    state.recordConfigured = true
  }

  /**
   * One reconcile pass: make the keychain and DSH's record hold the same,
   * usable grant, refreshing once when neither side has one.
   * @param {{force?: boolean, adopt?: boolean}} [options] - `force` refreshes over
   *   the network; `adopt` treats the stored record as another account's and replaces it.
   * @returns {Promise<object>} the status after the pass.
   */
  async function syncOnce(syncOptions = {}) {
    try {
      const nowMs = now()
      const read = await readClaudeCodeDocument()
      const keychainGrant = read === undefined ? undefined : grantFromDocument(read.doc)
      const record = await readRecord()
      // `adopt` means the record holds another account's grant: ignore it, and
      // overwrite it with this account's.
      const recordGrant =
        syncOptions.adopt !== true && record?.kind === 'grant' && record.payload?.type === 'oauth'
          ? record.payload
          : undefined
      state.recordConfigured = record !== undefined
      state.account = config.account
      if (keychainGrant?.subscriptionType !== undefined) state.subscriptionType = keychainGrant.subscriptionType

      const chosen = syncOptions.force === true ? undefined : chooseGrant({
        keychainGrant,
        recordGrant,
        nowMs,
        leadMs: config.refreshLeadMs,
      })

      let grant
      let source
      if (chosen !== undefined) {
        grant = chosen.grant
        source = chosen.source
      } else {
        const candidate = (freshestGrant({ keychainGrant, recordGrant }) ?? { grant: undefined }).grant
        if (candidate === undefined) {
          throw new Error(
            `claude-code-account: no Claude Code sign-in found for account "${config.account}" ` +
              `(keychain service "${config.keychainService}", config dir ${config.configDir}); ` +
              'run `claude auth login` with CLAUDE_CONFIG_DIR set to that directory first',
          )
        }
        grant = await refreshGrant({ grant: candidate, fetchImpl, nowMs })
        source = 'refresh'
        state.refreshedAt = nowMs
      }

      // Credential writes come first: the model request may already be waiting
      // on the record, while account metadata is only for reporting.
      if (source !== 'keychain' && read !== undefined) {
        applyGrantToDocument(read.doc, grant)
        await writeClaudeCodeDocument(read.doc, read.origin)
      }
      if (source !== 'record' || syncOptions.force === true) await writeRecord(grant)

      // Keep the account metadata fresh without making it a precondition of use.
      if (state.email === undefined || source === 'refresh') await accountInfo()

      state.source = source
      state.accessExpiresAt = grant.expires
      state.lastSyncAt = nowMs
      state.lastError = undefined
      return status()
    } catch (error) {
      state.lastError = error instanceof Error ? error.message : String(error)
      state.lastSyncAt = now()
      throw error
    }
  }

  /**
   * The last reconcile result, with no secret values.
   * @returns {object} a JSON-safe status document.
   */
  function status() {
    return {
      account: config.account,
      configDir: config.configDir,
      keychainService: config.keychainService,
      provider: config.provider,
      recordKey,
      email: state.email,
      subscriptionType: state.subscriptionType,
      planTier: state.planTier,
      signedInUntil: state.loginExpiresAt,
      accessExpiresAt: iso(state.accessExpiresAt),
      accessExpiresInMinutes:
        state.accessExpiresAt === undefined ? undefined : Math.round((state.accessExpiresAt - now()) / 60000),
      source: state.source,
      recordConfigured: state.recordConfigured,
      refreshedAt: iso(state.refreshedAt),
      lastSyncAt: iso(state.lastSyncAt),
      lastError: state.lastError,
    }
  }

  /**
   * Read-only view of this account's sign-in: nothing is refreshed or written.
   * @returns {Promise<object>} account facts, `signedIn: false` without a grant.
   */
  async function inspect() {
    const read = await readClaudeCodeDocument()
    const grant = read === undefined ? undefined : grantFromDocument(read.doc)
    const base = { account: config.account, configDir: config.configDir, keychainService: config.keychainService }
    if (grant === undefined) return { ...base, signedIn: false }
    await accountInfo()
    return {
      ...base,
      signedIn: true,
      email: state.email,
      subscriptionType: grant.subscriptionType ?? state.subscriptionType,
      accessExpiresAt: iso(grant.expires),
    }
  }

  /**
   * Sign this account out of Claude Code: delete its keychain item and its
   * `.credentials.json`. The config directory (history, settings) is kept.
   * Never touches DSH's credential record; the caller guarantees the account
   * is not the one the record serves.
   * @returns {Promise<{removed: boolean}>} whether a sign-in was found.
   */
  async function signOut() {
    let removed = false
    try {
      await execFileImpl('security', ['delete-generic-password', '-s', config.keychainService, '-a', user], {
        timeout: KEYCHAIN_TIMEOUT_MS,
      })
      removed = true
    } catch {
      // No keychain item: the grant may only live in the credentials file.
    }
    try {
      await readFile(credentialFile, 'utf8')
      await rm(credentialFile)
      removed = true
    } catch {
      // No credentials file.
    }
    if (await readClaudeCodeDocument() !== undefined) {
      throw new Error(`claude-code-account: could not sign "${config.account}" out (keychain service "${config.keychainService}")`)
    }
    state.email = undefined
    return { removed }
  }

  return { config, recordKey, syncOnce, status, inspect, signOut, readClaudeCodeDocument }
}
