/**
 * Drive `claude auth login` from DSH so a lapsed sign-in can be repaired
 * without the user typing a login command in a terminal.
 *
 * The CLI owns the OAuth dance: it prints an authorize URL, waits for the code
 * the browser shows, and writes the resulting grant into the keychain. This
 * module only feeds that flow: it spawns the CLI, hands back the URL for a
 * caller to open, streams the pasted code into the CLI's stdin, and reports the
 * outcome. The grant itself still lands in the keychain, so `syncOnce()` picks
 * it up unchanged.
 *
 * Nothing here can approve the account on the user's behalf — Anthropic's
 * consent page needs a signed-in browser — so the flow is "open the URL, the
 * user clicks Authorize, paste the code back". No terminal, no typing.
 */

import { spawn } from 'node:child_process'
import { homedir } from 'node:os'

import { normalizeConfig } from './sync.js'

/** How long a started login waits for its code before the CLI is killed. */
export const DEFAULT_LOGIN_TIMEOUT_MS = 30 * 60 * 1000

/** How long `login` waits for the CLI to print its authorize URL. */
export const DEFAULT_URL_WAIT_MS = 20_000

/** The authorize URL Claude Code prints, once its OSC-8 wrapper is stripped. */
export const LOGIN_URL_PATTERN = /https:\/\/claude\.com\/cai\/oauth\/authorize[^\s\u001b]*/

/**
 * What the CLI says when it rejects a pasted code and waits for another one.
 * A line like this, with the process still alive, means "try again", not "failed".
 */
export const REJECTED_CODE_PATTERN = /invalid code|make sure the full code|expired|denied|try again/i

/** States a login session moves through; anything else is a bug. */
export const LOGIN_STATES = ['idle', 'starting', 'awaiting_code', 'submitting', 'done', 'failed', 'cancelled', 'expired']

/**
 * Remove ANSI escapes (CSI colours and OSC-8 hyperlink wrappers) from CLI text.
 * @param {string} text - raw CLI output.
 * @returns {string} the same text with escapes removed.
 */
export function stripAnsi(text) {
  return String(text)
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
}

/**
 * Find the authorize URL in a chunk of CLI output.
 * @param {string} text - accumulated CLI output.
 * @returns {string|undefined} the URL, or undefined while the CLI is still starting.
 */
export function findLoginUrl(text) {
  const match = stripAnsi(text).match(LOGIN_URL_PATTERN)
  return match === null ? undefined : match[0].replace(/[\u0000-\u001f]+$/, '')
}

/**
 * The last non-empty line of CLI output, for reporting what the CLI said.
 * @param {string} text - accumulated CLI output.
 * @returns {string|undefined} a short message.
 */
export function lastLine(text) {
  const lines = stripAnsi(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('Paste code here'))
  return lines.length === 0 ? undefined : lines[lines.length - 1]
}

/**
 * The CLI's own success phrase, so a "login says" line reads "Login successful."
 * instead of the URL banner it shares a line with.
 * @param {string} text - accumulated CLI output.
 * @returns {string|undefined} the success phrase.
 */
export function successLine(text) {
  const match = stripAnsi(text).match(/login successful[^\n]*|logged in successfully[^\n]*/i)
  return match === null ? undefined : match[0].trim()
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
 * A duration an operator can read back: seconds under a minute, else minutes.
 * @param {number} millis - duration.
 * @returns {string} e.g. `20 s` or `30 min`.
 */
export function humanDuration(millis) {
  return millis < 60_000 ? `${Math.round(millis / 1000)} s` : `${Math.round(millis / 60_000)} min`
}

/**
 * Create the login driver the plugin and the CLI share.
 *
 * One pending login at a time: starting a second one cancels the first, so a
 * retry never leaves an orphaned CLI waiting for a code.
 * @param {object} options - wiring.
 * @param {object} [options.config] - raw or normalized plugin config.
 * @param {Function} [options.spawnImpl] - child_process.spawn replacement.
 * @param {Function} [options.now] - clock in epoch milliseconds.
 * @param {string} [options.home] - home directory, injectable for tests.
 * @param {number} [options.loginTimeoutMs] - how long to wait for a code.
 * @returns {{start: Function, waitForUrl: Function, submitCode: Function,
 *   cancel: Function, status: Function}} the flow.
 */
export function createLoginFlow(options = {}) {
  const config = normalizeConfig(options.config ?? {}, options.home ?? homedir())
  const spawnImpl = options.spawnImpl ?? spawn
  const now = options.now ?? Date.now
  const loginTimeoutMs = positiveInteger(options.loginTimeoutMs, DEFAULT_LOGIN_TIMEOUT_MS)

  /** @type {object|undefined} the one session that may be pending. */
  let current

  /**
   * A secret-free view of one session.
   * @param {object|undefined} session - the session.
   * @returns {object} status document.
   */
  function snapshot(session) {
    if (session === undefined) return { state: 'idle' }
    const view = { state: session.state, startedAt: new Date(session.startedAt).toISOString() }
    if (session.url !== undefined) view.url = session.url
    if (session.expiresAt !== undefined) view.expiresAt = new Date(session.expiresAt).toISOString()
    if (session.message !== undefined) view.message = session.message
    return view
  }

  /** Wake every waiter with the session's final view. */
  function settle(session) {
    const view = snapshot(session)
    for (const resolve of session.waiters.splice(0)) resolve(view)
    for (const resolve of session.urlWaiters.splice(0)) resolve(view.url)
  }

  /** Move a session to a terminal state once. */
  function finish(session, state, message) {
    if (session.state === 'done' || session.state === 'failed' || session.state === 'cancelled' || session.state === 'expired') {
      return
    }
    session.state = state
    if (message !== undefined) session.message = message
    clearTimeout(session.timer)
    settle(session)
  }

  /**
   * Abort a pending login, if any.
   * @returns {object} the session's final view.
   */
  function cancel() {
    const session = current
    if (session === undefined) return { state: 'idle' }
    if (session.state === 'starting' || session.state === 'awaiting_code' || session.state === 'submitting') {
      try {
        session.child?.kill('SIGTERM')
      } catch {
        // A CLI that already exited needs no kill.
      }
      finish(session, 'cancelled', 'cancelled before the code was submitted')
    }
    return snapshot(session)
  }

  /**
   * Start a login for the configured account.
   * @param {{email?: string}} [startOptions] - optional address to pre-fill.
   * @returns {object} the session view right after spawn (may be `starting`).
   */
  function start(startOptions = {}) {
    cancel()
    const args = ['auth', 'login']
    if (typeof startOptions.email === 'string' && startOptions.email.trim() !== '') {
      args.push('--email', startOptions.email.trim())
    }
    const session = {
      state: 'starting',
      startedAt: now(),
      waiters: [],
      urlWaiters: [],
      output: '',
    }
    session.expiresAt = session.startedAt + loginTimeoutMs
    current = session

    let child
    try {
      child = spawnImpl(config.claudeCommand, args, {
        env: { ...process.env, CLAUDE_CONFIG_DIR: config.configDir },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      finish(session, 'failed', error instanceof Error ? error.message : String(error))
      return snapshot(session)
    }
    session.child = child

    session.timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // Already gone.
      }
      finish(session, 'expired', `no code was submitted within ${humanDuration(loginTimeoutMs)}`)
    }, loginTimeoutMs)
    if (typeof session.timer.unref === 'function') session.timer.unref()

    /** Fold one output chunk into the session: URL first, then any message. */
    const consume = (chunk) => {
      session.output += String(chunk)
      if (session.url === undefined) {
        const url = findLoginUrl(session.output)
        if (url !== undefined) {
          session.url = url
          if (session.state === 'starting') session.state = 'awaiting_code'
          for (const resolve of session.urlWaiters.splice(0)) resolve(url)
        }
      }
      // A rejected code does not exit the CLI: it prints a diagnostic and waits
      // for another code. Report that rejection now, and go back to accepting a
      // code, instead of leaving the caller blocked until the timeout.
      if (session.state !== 'submitting' || session.submittedAt === undefined) return
      const answer = stripAnsi(session.output.slice(session.submittedAt))
      if (!REJECTED_CODE_PATTERN.test(answer)) return
      session.state = 'awaiting_code'
      session.message = lastLine(answer)
      settle(session)
    }
    child.stdout?.on('data', consume)
    child.stderr?.on('data', consume)
    child.on?.('error', (error) => finish(session, 'failed', error instanceof Error ? error.message : String(error)))
    child.on?.('exit', (code) => {
      // An exit 0 without an authorize URL and without a submitted code means the
      // CLI never got as far as the OAuth step: report that, never a success.
      if (code === 0 && session.url === undefined && session.submittedAt === undefined) {
        finish(
          session,
          'failed',
          lastLine(session.output) ?? `claude auth login exited without printing an authorize URL (${config.claudeCommand})`,
        )
        return
      }
      if (code === 0) finish(session, 'done', successLine(session.output) ?? lastLine(session.output))
      else finish(session, 'failed', lastLine(session.output) ?? `claude auth login exited with code ${code}`)
    })
    return snapshot(session)
  }

  /**
   * Wait for the authorize URL the CLI prints on startup.
   * @param {number} [timeoutMs] - how long to wait.
   * @returns {Promise<string|undefined>} the URL, or undefined on timeout/failure.
   */
  function waitForUrl(timeoutMs = DEFAULT_URL_WAIT_MS) {
    const session = current
    if (session === undefined) throw new Error('claude-code-account: no login in progress — run action "login" first')
    if (session.url !== undefined) return Promise.resolve(session.url)
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(undefined), timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      session.urlWaiters.push((url) => {
        clearTimeout(timer)
        resolve(url)
      })
    })
  }

  /**
   * Hand the code the browser showed to the waiting CLI.
   * @param {string} code - the authorization code.
   * @returns {Promise<object>} the final session view once the CLI exits.
   */
  async function submitCode(code) {
    const session = current
    if (session === undefined || session.child === undefined) {
      throw new Error('claude-code-account: no login in progress — run action "login" first')
    }
    if (session.state !== 'awaiting_code' && session.state !== 'starting') {
      throw new Error(`claude-code-account: the login is ${session.state}, not waiting for a code`)
    }
    if (typeof code !== 'string' || code.trim() === '') {
      throw new Error('claude-code-account: submit_code needs the code the browser showed after authorizing')
    }
    session.state = 'submitting'
    session.submittedAt = session.output.length
    const done = new Promise((resolve) => session.waiters.push(resolve))
    session.child.stdin?.write(`${code.trim()}\n`)
    return done
  }

  /**
   * The current session, with no secret values.
   * @returns {object} status document.
   */
  function status() {
    return snapshot(current)
  }

  return { config, start, waitForUrl, submitCode, cancel, status }
}
