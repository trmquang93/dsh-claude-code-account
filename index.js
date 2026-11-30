/**
 * `@local/dsh-claude-code-account` — use a Claude Code sign-in as a DSH model provider.
 *
 * Claude Code keeps its Claude Pro/Max OAuth grant in the login keychain, one
 * item per `CLAUDE_CONFIG_DIR`. DSH's pi-ai adapter keeps its own copy of that
 * grant in the credential record `llm-pi-ai/<provider>` and refreshes it when
 * it expires. This plugin keeps the two sides on the same rotating chain, so
 * the Claude Code account named in the plugin config powers DSH model requests
 * (through the `anthropic` provider route) without a second OAuth sign-in and
 * without breaking the account's Claude Code CLI login.
 *
 * The provider route itself is configuration, not code: `llm-pi-ai` must list
 * `anthropic` in its `providers` dict (the profile's `cordis.patch.yml` does).
 * This plugin only maintains the credential and exposes its status as a tool.
 */

import { readFileSync } from 'node:fs'
import { candidateAccounts, readState, stateFilePath, writeState } from './accounts.js'
import { createLoginFlow } from './login.js'
import { createAccountSync, normalizeConfig } from './sync.js'

/** Plugin-owned Claude catalog, independent of the pi-ai version bundled in the app. */
/** Runtime name of the llm-pi-ai plugin (its exported `name`). */
const PI_AI_PLUGIN = 'llm-pi-ai'
const MODELS = JSON.parse(readFileSync(new URL('./models.json', import.meta.url), 'utf8')).models

/** Service key and Typert namespace the account manager page calls. */
const SERVICE_KEY = 'claudeCodeAccounts'
const NAMESPACE = 'claudeCodeAccounts'
const PACKAGE_NAME = '@trmquang93/dsh-claude-code-account'
const JSON_CODEC = { mode: 'src-json' }

/**
 * Typert descriptor for the manager Remotes.
 * @returns {object} contribution for `typert.register`.
 */
function typertContribution() {
  const field = (name, description) => ({ name, wire: name, description, source: 'json', codec: JSON_CODEC })
  const invocation = (method, description, parameters) => ({
    id: `${PACKAGE_NAME}#${NAMESPACE}/${method}`,
    service: SERVICE_KEY,
    namespace: NAMESPACE,
    method,
    description,
    invocation: { kind: 'direct' },
    parameters,
    result: JSON_CODEC,
  })
  return {
    package: PACKAGE_NAME,
    face: 'host',
    model: { services: [], events: [], objects: [] },
    schemas: [],
    invocations: [
      invocation('overview', 'List the Claude Code accounts, the active one and any sign-in in progress.', []),
      invocation('login', 'Start `claude auth login` for an account and return its authorize URL.', [
        field('account', 'Account name: letters, digits, "-" or "_"; a new name creates ~/.claude-<name>.'),
        field('email', 'Optional address to pre-fill on the authorize page.'),
      ]),
      invocation('submitCode', 'Finish a sign-in with the code the browser showed; the account becomes active.', [
        field('account', 'Account name the sign-in was started for.'),
        field('code', 'Authorization code shown after approving.'),
      ]),
      invocation('cancelLogin', 'Abandon a pending sign-in.', [field('account', 'Account name.')]),
      invocation('remove', 'Sign an inactive account out of Claude Code (its keychain item); the config directory stays.', [
        field('account', 'Account name; the active account cannot be removed.'),
      ]),
      invocation('switchTo', 'Make a signed-in account the one the anthropic route uses.', [field('account', 'Account name.')]),
      invocation('sync', 'Refresh the active account\'s token now.', []),
    ],
  }
}

/** Cordis plugin name. */
export const name = 'claude-code-account'

/** The credential store is the whole reason this plugin exists. */
export const inject = ['credentials']

/** Guidance sentence installed into the system prompt. */
const GUIDANCE =
  'DSH can use a Claude Code account (Claude Pro/Max) through the `anthropic` provider route. ' +
  '`claude_code_account` reports which Claude Code account is powering it (email, plan, token expiry), ' +
  'can force a token sync, and can drive a fresh `claude auth login` when the stored sign-in has expired ' +
  '(action "login" returns the authorize URL, action "submit_code" hands the browser\'s code to the CLI). ' +
  'Several accounts can be signed in at once: action "login" with a new `account` name adds one, action "list" shows them, ' +
  'action "switch" picks the one the route uses (one at a time), and action "remove" signs an inactive one out; ' +
  'the account, config directory and provider route live in the plugin configuration and the profile `cordis.patch.yml`.'

/**
 * A positive duration in milliseconds from config, or the fallback.
 * @param {unknown} value - configured duration.
 * @param {number} fallback - default.
 * @returns {number} milliseconds.
 */
function positiveDuration(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

/**
 * Log through the host logger, tolerating a composition without one.
 * @param {object} ctx - plugin context.
 * @param {'info'|'warn'} level - log level.
 * @param {string} message - message to log.
 */
function log(ctx, level, message) {
  const logger = ctx.logger
  if (logger !== undefined && typeof logger[level] === 'function') logger[level](message)
}

/**
 * Mount the sync timer and the status tool.
 * @param {object} ctx - Cordis plugin context.
 * @param {object} [config] - plugin configuration.
 * @param {{execFileImpl?: Function, fetchImpl?: Function, spawnImpl?: Function, home?: string, user?: string}} [deps] -
 *   replacements for the keychain, network, CLI and home directory; Cordis passes none.
 */
export function apply(ctx, config = {}, deps = {}) {
  // Fail loud at load on a config mistake (malformed account, bad durations):
  // a typo must not silently leave DSH without a credential.
  const resolved = normalizeConfig(config, deps.home)
  const stateFile = stateFilePath(config, deps.home)

  /** Raw config for one account: the configured one keeps its `configDir`, others derive theirs. */
  const rawFor = (account) => ({
    ...config,
    account,
    configDir: account === resolved.account ? config.configDir : undefined,
  })
  /** The config directory an account name resolves to (throws on a malformed name). */
  const resolveDir = (account) => normalizeConfig(rawFor(account), deps.home).configDir

  // One sync per account, created on first use. They share the single
  // credential record: only the active account's sync writes it.
  const syncs = new Map()
  const syncFor = (account) => {
    let sync = syncs.get(account)
    if (sync === undefined) {
      // The static `inject` above guarantees the service before `apply` runs;
      // the sync writes its grant through it so a live DSH applies the
      // credential without a restart.
      sync = createAccountSync({ ...deps, config: rawFor(account), credentials: ctx.credentials })
      syncs.set(account, sync)
    }
    return sync
  }

  // A lapsed or missing sign-in is repaired by Claude Code itself: this plugin
  // only starts `claude auth login` for the account's config directory, hands
  // back the authorize URL, feeds it the code the browser showed, and then
  // syncs the refreshed keychain grant into the record.
  const flows = new Map()
  let lastLogin
  const flowFor = (account) => {
    let flow = flows.get(account)
    if (flow === undefined) {
      flow = createLoginFlow({
        config: rawFor(account),
        ...(deps.spawnImpl === undefined ? {} : { spawnImpl: deps.spawnImpl }),
        ...(deps.home === undefined ? {} : { home: deps.home }),
        // Read from the live config rather than a constant inside login.js: a
        // profile patch applies on HMR, and the imported module would keep the
        // old value until DSH restarts.
        loginTimeoutMs: positiveDuration(config.loginTimeoutMs, 30 * 60 * 1000),
      })
      flows.set(account, flow)
    }
    return flow
  }

  // `active` is the account the route uses; `recordOwner` is the account whose
  // grant the credential record holds. They differ only between a switch and
  // its first successful sync, and then the record must be replaced, never
  // merged into the new account's keychain.
  let active = resolved.account
  let recordOwner = resolved.account
  const persist = () => writeState(stateFile, { active, recordOwner })
  const ready = readState(stateFile).then(
    (stored) => {
      if (stored.active === undefined) return
      active = stored.active
      recordOwner = stored.recordOwner ?? stored.active
    },
    (error) => {
      log(ctx, 'warn', `claude-code-account: ignoring unreadable state file ${stateFile}: ${error instanceof Error ? error.message : String(error)}`)
    },
  )

  // Switches and timer passes both touch the record: run them one at a time.
  let queue = Promise.resolve()
  const serial = (task) => {
    const run = queue.then(task)
    queue = run.then(() => undefined, () => undefined)
    return run
  }

  /** One reconcile pass for the active account. */
  const syncActive = (syncOptions = {}) =>
    serial(async () => {
      await ready
      const status = await syncFor(active).syncOnce({ ...syncOptions, adopt: recordOwner !== active })
      if (recordOwner !== active) {
        recordOwner = active
        await persist()
      }
      return status
    })

  /**
   * Make an account the one the route uses.
   * @param {string} target - signed-in account name.
   * @returns {Promise<object>} the target's status after its grant is in the record.
   */
  const activate = (target) =>
    serial(async () => {
      await ready
      const next = syncFor(target)
      const info = await next.inspect()
      if (!info.signedIn) {
        throw new Error(
          `claude-code-account: account "${target}" has no Claude Code sign-in (${info.configDir}); ` +
            `run action "login" with account "${target}" first`,
        )
      }
      const previous = active
      if (previous !== target && recordOwner === previous) {
        // DSH may have rotated the previous account's refresh token inside the
        // record: write that chain back to its keychain before the record is
        // replaced, or the account would need a new login.
        try {
          await syncFor(previous).syncOnce()
        } catch (error) {
          log(ctx, 'warn', `claude-code-account: could not save "${previous}" before switching: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      active = target
      await persist()
      let status
      try {
        status = await next.syncOnce({ adopt: true })
      } catch (error) {
        active = previous
        await persist()
        throw error
      }
      recordOwner = target
      await persist()
      return status
    })

  /**
   * Every account found on this machine, signed in or not, with the active one marked.
   * @returns {Promise<object[]>} account rows without secrets.
   */
  const listAccounts = async () => {
    await ready
    const names = await candidateAccounts({ accounts: resolved.accounts, resolveDir, active, home: deps.home })
    const infos = await Promise.all(names.map((name) => syncFor(name).inspect()))
    return infos
      .filter((info) => info.signedIn || info.account === active)
      .map((info) => ({
        account: info.account,
        configDir: info.configDir,
        signedIn: info.signedIn,
        active: info.account === active,
        ...(info.email === undefined ? {} : { email: info.email }),
        ...(info.subscriptionType === undefined ? {} : { subscriptionType: info.subscriptionType }),
        ...(info.accessExpiresAt === undefined ? {} : { accessExpiresAt: info.accessExpiresAt }),
      }))
  }

  /** Sign-ins in progress or just finished, one per account that started one. */
  const loginViews = () =>
    [...flows.entries()]
      .map(([account, flow]) => ({ account, ...flow.status() }))
      .filter((view) => view.state !== 'idle')

  /**
   * What the account manager shows: accounts, pending sign-ins, and the sync state of the active one.
   * @returns {Promise<object>} JSON-safe view.
   */
  const overview = async () => {
    const accounts = await listAccounts()
    const status = syncFor(active).status()
    return {
      active,
      provider: resolved.provider,
      accounts,
      logins: loginViews(),
      ...(status.lastError === undefined ? {} : { lastError: status.lastError }),
      ...(status.accessExpiresAt === undefined ? {} : { accessExpiresAt: status.accessExpiresAt }),
    }
  }

  /** Start a sign-in for `account` and wait for its authorize URL. */
  const startLogin = async (account, email) => {
    await ready
    resolveDir(account)
    lastLogin = account
    const flow = flowFor(account)
    flow.start({ email })
    await flow.waitForUrl()
    return { account, ...flow.status() }
  }

  /** Finish a sign-in with the browser's code; a successful one becomes the active account. */
  const finishLogin = async (account, code) => {
    await ready
    const outcome = await flowFor(account).submitCode(code)
    if (outcome.state === 'done') await activate(account)
    return { account, ...outcome }
  }

  /** Sign an inactive account out and forget its pending login. */
  const removeAccount = (target) =>
    serial(async () => {
      await ready
      resolveDir(target)
      if (target === active) {
        throw new Error(
          `claude-code-account: "${target}" is the active account; switch to another account before removing it`,
        )
      }
      flows.get(target)?.cancel()
      flows.delete(target)
      await syncFor(target).signOut()
    })

  // The account manager page calls these through Typert Remotes: the gateway
  // passes the descriptor's parameters positionally and expects JSON back.
  const manager = Object.freeze({
    overview,
    login: (account, email) => startLogin(account, email),
    submitCode: (account, code) => finishLogin(account, code),
    remove: async (account) => {
      await removeAccount(account)
      return overview()
    },
    cancelLogin: async (account) => ({ account, ...flowFor(account).cancel() }),
    switchTo: async (account) => {
      await activate(account)
      return overview()
    },
    sync: async () => {
      await syncActive({ force: true })
      return overview()
    },
  })
  // The gateway requires the provided service to be the object its
  // `typertRemote` binding names.
  const service = { ...manager }
  service.typertRemote = Object.freeze({ service, serviceKey: SERVICE_KEY, namespace: NAMESPACE })
  ctx.reflect.provide(SERVICE_KEY, service)
  ctx.inject(['typert'], (typertCtx) => {
    try {
      typertCtx.typert.register(typertContribution())
    } catch (error) {
      log(ctx, 'warn', `claude-code-account: Typert registration failed; the account manager page is unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  // Serve this plugin's own Claude model list on the route, whatever pi-ai
  // version the app bundles. Runs on the raw llm-pi-ai config before it is
  // resolved; a `models` list the profile sets itself wins.
  ctx.on('internal/config', (fiber, next) => {
    const raw = next()
    if (fiber.runtime?.name !== PI_AI_PLUGIN || raw === null || typeof raw !== 'object') return raw
    const route = raw.providers?.[resolved.provider]
    if (route === undefined || route === null || route.models !== undefined) return raw
    return {
      ...raw,
      providers: { ...raw.providers, [resolved.provider]: { ...route, models: structuredClone(MODELS) } },
    }
 }, { global: true })

  // llm-pi-ai may have resolved its config before this hook existed (it loads
  // earlier in the profile): re-apply its stored config once so the list lands.
  const reapply = () => {
    for (const runtime of ctx.registry.values()) {
      if (runtime.name !== PI_AI_PLUGIN) continue
      for (const fiber of runtime.fibers) {
        try {
          void Promise.resolve(fiber.update(fiber.config, true)).catch((error) => {
            log(ctx, 'warn', `claude-code-account: could not apply model list: ${error instanceof Error ? error.message : String(error)}`)
          })
        } catch (error) {
          log(ctx, 'warn', `claude-code-account: could not apply model list: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  }
  const reapplyTimer = setTimeout(reapply, 0)
  ctx.effect(() => () => clearTimeout(reapplyTimer))

  /** Run one reconcile pass without letting a failure escape into the timer. */
  const tick = () => {
    syncActive()
      .then((status) => {
        log(
          ctx,
          'info',
          `claude-code-account: ${status.account} ${status.subscriptionType ?? 'signed in'} ` +
            `(${status.email ?? status.configDir}), access token valid for ${status.accessExpiresInMinutes} min ` +
            `via ${status.source}`,
        )
      })
      .catch((error) => {
        log(ctx, 'warn', `claude-code-account: sync failed: ${error instanceof Error ? error.message : String(error)}`)
      })
  }

  // Startup pass plus a periodic re-check. The interval is well below the
  // access-token lifetime, so DSH's own request path almost never has to
  // refresh and the two sides stay on one chain.
  ctx.effect(() => {
    tick()
    const timer = setInterval(tick, resolved.intervalMs)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  })

  ctx.inject(['tools'], (toolsCtx) => {
    toolsCtx.effect(() => {
      const registration = toolsCtx.tools.register({
        name: 'claude_code_account',
        description:
          'Show, refresh or repair the Claude Code account that powers this session\'s `anthropic` provider route. ' +
          'Reports the account email, subscription and access-token expiry, and whether DSH holds the matching credential. ' +
          'action:"sync" forces a reconcile/refresh against the Claude Code keychain; ' +
          'action:"login" starts `claude auth login` and returns the URL to open ' +
          '(the user authorizes in a browser, then its code goes to action:"submit_code", which also makes that account the active one); ' +
          'pass `account` to sign in another account alongside the existing ones; ' +
          'action:"list" shows every signed-in account; action:"switch" makes `account` the one the route uses; ' +
          'action:"remove" signs an inactive `account` out; ' +
          'action:"cancel_login" abandons a pending login. It never prints tokens.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: {
              type: 'string',
              enum: ['status', 'sync', 'login', 'submit_code', 'cancel_login', 'list', 'switch', 'remove'],
              description:
                'status (default) reads the active account; sync refreshes when the token is near expiry; ' +
                'login starts a fresh sign-in and returns its authorize URL; submit_code finishes it and activates the account; ' +
                'cancel_login abandons a pending sign-in; list shows all signed-in accounts; switch activates `account`; ' +
                'remove signs an inactive `account` out of Claude Code (its config directory stays).',
            },
            account: {
              type: 'string',
              description:
                'login/submit_code/cancel_login/switch: the account name. A new name (letters, digits, "-", "_") ' +
                'signs in a new account stored in ~/.claude-<name>; default for login is the active account.',
            },
            email: {
              type: 'string',
              description: 'login only: the address to pre-fill on the authorize page (optional).',
            },
            code: {
              type: 'string',
              description: 'submit_code only: the authorization code the browser showed after the user approved.',
            },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              account: { type: 'string' },
              configDir: { type: 'string' },
              keychainService: { type: 'string' },
              provider: { type: 'string' },
              providerRegistered: { type: 'boolean' },
              email: { type: 'string' },
              subscriptionType: { type: 'string' },
              planTier: { type: 'string' },
              accessExpiresAt: { type: 'string' },
              accessExpiresInMinutes: { type: 'number' },
              source: { type: 'string' },
              recordConfigured: { type: 'boolean' },
              lastSyncAt: { type: 'string' },
              lastError: { type: 'string' },
              loginState: { type: 'string' },
              loginUrl: { type: 'string' },
              loginMessage: { type: 'string' },
              activeAccount: { type: 'string' },
              accounts: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    account: { type: 'string' },
                    configDir: { type: 'string' },
                    email: { type: 'string' },
                    subscriptionType: { type: 'string' },
                    signedIn: { type: 'boolean' },
                    active: { type: 'boolean' },
                  },
                },
              },
            },
          },
          render: (_args, value) => [
            {
              type: 'text',
              text:
                `Claude Code account: ${value.email ?? value.configDir} (${value.subscriptionType ?? 'unknown plan'})\n` +
                `route: ${value.provider}${value.providerRegistered === false ? ' (NOT registered — add it to llm-pi-ai)' : ''}\n` +
                `access token: ${value.accessExpiresAt ?? 'unknown'}` +
                (value.accessExpiresInMinutes === undefined ? '' : ` (${value.accessExpiresInMinutes} min)`) +
                `\ncredential record: ${value.recordConfigured ? 'set' : 'missing'}, source: ${value.source ?? 'none'}` +
                (value.loginState === undefined ? '' : `\nlogin: ${value.loginState}`) +
                (value.loginUrl === undefined ? '' : `\nopen: ${value.loginUrl}`) +
                (value.loginMessage === undefined ? '' : `\nlogin says: ${value.loginMessage}`) +
                (value.lastError === undefined ? '' : `\nlast error: ${value.lastError}`) +
                (value.accounts === undefined
                  ? ''
                  : '\naccounts:\n' +
                    value.accounts
                      .map(
                        (entry) =>
                          `${entry.active ? '*' : ' '} ${entry.account}: ${entry.signedIn ? `${entry.email ?? 'signed in'} (${entry.subscriptionType ?? 'unknown plan'})` : 'not signed in'} [${entry.configDir}]`,
                      )
                      .join('\n')),
            },
          ],
        },
        async execute(args) {
          const action = args.action ?? 'status'
          const llm = ctx.get('llm')
          const registered =
            llm === undefined
              ? undefined
              : llm
                  .listProviders()
                  .some((entry) => entry?.id === resolved.provider || entry?.provider === resolved.provider || entry?.name === resolved.provider)
          /** One tool result: the sync status plus, when present, the login view. */
          const present = (status, loginView) => ({
            account: status.account,
            activeAccount: active,
            configDir: status.configDir,
            keychainService: status.keychainService,
            provider: resolved.provider,
            ...(registered === undefined ? {} : { providerRegistered: registered }),
            ...(status.email === undefined ? {} : { email: status.email }),
            ...(status.subscriptionType === undefined ? {} : { subscriptionType: status.subscriptionType }),
            ...(status.planTier === undefined ? {} : { planTier: status.planTier }),
            ...(status.accessExpiresAt === undefined ? {} : { accessExpiresAt: status.accessExpiresAt }),
            ...(status.accessExpiresInMinutes === undefined ? {} : { accessExpiresInMinutes: status.accessExpiresInMinutes }),
            ...(status.source === undefined ? {} : { source: status.source }),
            recordConfigured: status.recordConfigured,
            ...(status.lastSyncAt === undefined ? {} : { lastSyncAt: status.lastSyncAt }),
            ...(status.lastError === undefined ? {} : { lastError: status.lastError }),
            ...(loginView === undefined ? {} : { loginState: loginView.state }),
            ...(loginView?.url === undefined ? {} : { loginUrl: loginView.url }),
            ...(loginView?.message === undefined ? {} : { loginMessage: loginView.message }),
          })

          const account = typeof args.account === 'string' && args.account.trim() !== '' ? args.account.trim() : undefined
          if (account !== undefined) resolveDir(account)
          await ready

          if (action === 'login') {
            const target = account ?? active
            lastLogin = target
            const flow = flowFor(target)
            flow.start({ email: args.email })
            // Report the URL with the result: the caller opens it, and the user
            // authorizes there. Nothing is typed into a terminal.
            await flow.waitForUrl()
            return present(syncFor(target).status(), flow.status())
          }
          if (action === 'submit_code') {
            const target = account ?? lastLogin ?? active
            const outcome = await flowFor(target).submitCode(args.code)
            if (outcome.state !== 'done') return present(syncFor(target).status(), outcome)
            // The CLI wrote a fresh grant into the keychain; activate the
            // account so the anthropic route uses it without waiting for the
            // next timer tick.
            return present(await activate(target), outcome)
          }
          if (action === 'cancel_login') {
            const target = account ?? lastLogin ?? active
            return present(syncFor(active).status(), flowFor(target).cancel())
          }
          if (action === 'switch') {
            if (account === undefined) throw new Error('claude-code-account: switch needs `account`')
            return present(await activate(account))
          }
          if (action === 'remove') {
            if (account === undefined) throw new Error('claude-code-account: remove needs `account`')
            await removeAccount(account)
            return { ...present(syncFor(active).status()), accounts: await listAccounts() }
          }
          if (action === 'list') {
            return { ...present(syncFor(active).status()), accounts: await listAccounts() }
          }
          return present(action === 'sync' ? await syncActive({ force: true }) : syncFor(active).status())
        },
      })
      return () => registration()
    })
  })

  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.effect(() =>
      promptCtx.systemPrompt.section({
        name: 'tool:claude-code-account',
        order: promptCtx.systemPrompt.getSectionOrder('TOOL_PTY'),
        text: GUIDANCE,
      }),
    )
  })
}
