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
import { createLoginFlow } from './login.js'
import { createAccountSync, normalizeConfig } from './sync.js'

/** Plugin-owned Claude catalog, independent of the pi-ai version bundled in the app. */
/** Runtime name of the llm-pi-ai plugin (its exported `name`). */
const PI_AI_PLUGIN = 'llm-pi-ai'
const MODELS = JSON.parse(readFileSync(new URL('./models.json', import.meta.url), 'utf8')).models

/** Cordis plugin name. */
export const name = 'claude-code-account'

/** The credential store is the whole reason this plugin exists. */
export const inject = ['credentials']

/** Guidance sentence installed into the system prompt. */
const GUIDANCE =
  'DSH can use a Claude Code account (Claude Pro/Max) through the `anthropic` provider route. ' +
  '`claude_code_account` reports which Claude Code account is powering it (email, plan, token expiry), ' +
  'can force a token sync, and can drive a fresh `claude auth login` when the stored sign-in has expired ' +
  '(action "login" returns the authorize URL, action "submit_code" hands the browser\'s code to the CLI); ' +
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
 */
export function apply(ctx, config = {}) {
  // Fail loud at load on a config mistake (unknown account, bad durations):
  // a typo must not silently leave DSH without a credential.
  const resolved = normalizeConfig(config)
  // The static `inject` above guarantees the service before `apply` runs; the
  // sync writes its grant through it so a live DSH applies the credential
  // without a restart.
  const sync = createAccountSync({ config: resolved, credentials: ctx.credentials })
  // A lapsed sign-in is repaired by Claude Code itself: this plugin only starts
  // `claude auth login`, hands back the authorize URL, feeds it the code the
  // browser showed, and then syncs the refreshed keychain grant into the record.
  const login = createLoginFlow({
    config: resolved,
    // Read from the live config rather than a constant inside login.js: a
    // profile patch applies on HMR, and the imported module would keep the old
    // value until DSH restarts.
    loginTimeoutMs: positiveDuration(config.loginTimeoutMs, 30 * 60 * 1000),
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
    sync
      .syncOnce()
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
          'action:"login" starts `claude auth login` for the configured account and returns the URL to open ' +
          '(the user authorizes in a browser, then its code goes to action:"submit_code"); ' +
          'action:"cancel_login" abandons a pending login. It never prints tokens.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: {
              type: 'string',
              enum: ['status', 'sync', 'login', 'submit_code', 'cancel_login'],
              description:
                'status (default) reads the current state; sync refreshes when the token is near expiry; ' +
                'login starts a fresh sign-in and returns its authorize URL; submit_code finishes it; ' +
                'cancel_login abandons a pending sign-in.',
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
                (value.lastError === undefined ? '' : `\nlast error: ${value.lastError}`),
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

          if (action === 'login') {
            login.start({ email: args.email })
            // Report the URL with the result: the caller opens it, and the user
            // authorizes there. Nothing is typed into a terminal.
            await login.waitForUrl()
            return present(sync.status(), login.status())
          }
          if (action === 'submit_code') {
            const outcome = await login.submitCode(args.code)
            if (outcome.state !== 'done') return present(sync.status(), outcome)
            // The CLI wrote a fresh grant into the keychain; adopt it now so the
            // anthropic route works without waiting for the next timer tick.
            return present(await sync.syncOnce({ force: true }), outcome)
          }
          if (action === 'cancel_login') return present(sync.status(), login.cancel())
          return present(action === 'sync' ? await sync.syncOnce({ force: true }) : sync.status())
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
