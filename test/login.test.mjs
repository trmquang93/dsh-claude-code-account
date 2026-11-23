/**
 * Unit tests for the login driver.
 *
 * The behaviour that matters is the hand-off: the CLI's authorize URL must be
 * found through its ANSI/OSC-8 wrapper, the code must reach the CLI's stdin
 * exactly once, and every exit path (success, bad code, timeout, retry) must
 * settle the session so the tool never reports a login that is not running.
 * The child process is faked, so nothing here opens a browser or a network
 * connection.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createLoginFlow, findLoginUrl, humanDuration, lastLine, stripAnsi } from '../login.js'

const HOME = '/Users/tester'
const NOW = 1_800_000_000_000

const URL =
  'https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e' +
  '&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback' +
  '&state=abc123&code_challenge=xyz&code_challenge_method=S256'

/** A child process stand-in with the streams the driver touches. */
function fakeChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.writes = []
  child.stdin = { write: (chunk) => child.writes.push(String(chunk)) }
  child.killed = false
  child.kill = () => {
    child.killed = true
    return true
  }
  return child
}

/** A spawn stand-in that records each call and returns a fresh child. */
function fakeSpawn() {
  const calls = []
  const spawnImpl = (command, args, options) => {
    const child = fakeChild()
    calls.push({ command, args, options, child })
    return child
  }
  return { spawnImpl, calls }
}

/** A flow over a fixed home, with a controllable clock and spawn. */
function flow(extra = {}) {
  const spawn = fakeSpawn()
  const created = createLoginFlow({
    config: { account: 'personal' },
    home: HOME,
    spawnImpl: spawn.spawnImpl,
    now: () => NOW,
    ...extra,
  })
  return { created, ...spawn }
}

test('stripAnsi removes colour codes and OSC-8 hyperlink wrappers', () => {
  const wrapped = '\u001b]8;;https://example.com\u0007https://example.com\u001b]8;;\u0007\u001b[1mdone\u001b[0m'
  assert.equal(stripAnsi(wrapped), 'https://example.comdone')
})

test('findLoginUrl finds the authorize URL inside the CLI banner', () => {
  const banner = `Opening browser to sign in…\nIf the browser didn't open, visit: \u001b]8;;${URL}\u0007${URL}\u001b]8;;\u0007\nPaste code here if prompted > `
  assert.equal(findLoginUrl(banner), URL)
  assert.equal(findLoginUrl('Opening browser to sign in…'), undefined)
})

test('lastLine reports the CLI message and skips the paste prompt', () => {
  assert.equal(lastLine('Opening browser…\r\nLogin successful.\r\nPaste code here if prompted > '), 'Login successful.')
  assert.equal(lastLine('Paste code here if prompted > '), undefined)
})

test('start spawns the CLI in the account config dir and awaits the URL', async () => {
  const f = flow()
  const started = f.created.start({ email: 'me@example.com' })
  assert.equal(started.state, 'starting')
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].command, 'claude')
  assert.deepEqual(f.calls[0].args, ['auth', 'login', '--email', 'me@example.com'])
  assert.equal(f.calls[0].options.env.CLAUDE_CONFIG_DIR, `${HOME}/.claude-personal`)

  // The URL arrives a moment later, wrapped like the real banner.
  f.calls[0].child.stdout.emit('data', Buffer.from(`visit: \u001b]8;;${URL}\u0007${URL}\u001b]8;;\u0007\n`))
  assert.equal(f.created.status().state, 'awaiting_code')
  assert.equal(f.created.status().url, URL)
  assert.equal(await f.created.waitForUrl(50), URL)
})

test('submitCode writes the code once and reports success on exit 0', async () => {
  const f = flow()
  f.created.start()
  const child = f.calls[0].child
  child.stdout.emit('data', Buffer.from(URL))

  const finished = f.created.submitCode('  the-code  ')
  assert.equal(f.created.status().state, 'submitting')
  assert.deepEqual(child.writes, ['the-code\n'])

  child.stdout.emit('data', Buffer.from('\nLogin successful.\n'))
  child.emit('exit', 0)
  const outcome = await finished
  assert.equal(outcome.state, 'done')
  assert.equal(outcome.message, 'Login successful.')
})

test('a rejected code returns to awaiting_code so the caller can retry, never a false success', async () => {
  const f = flow()
  f.created.start()
  const child = f.calls[0].child
  child.stdout.emit('data', Buffer.from(URL))

  // The real CLI keeps running after a bad code and waits for another one.
  const first = f.created.submitCode('stale-code')
  child.stderr.emit('data', Buffer.from('Invalid code. Please make sure the full code was copied.\n'))
  const rejected = await first
  assert.equal(rejected.state, 'awaiting_code')
  assert.match(rejected.message, /Invalid code/)

  const second = f.created.submitCode('fresh-code')
  assert.deepEqual(child.writes, ['stale-code\n', 'fresh-code\n'])
  child.stdout.emit('data', Buffer.from('Login successful.\n'))
  child.emit('exit', 0)
  const done = await second
  assert.equal(done.state, 'done')
  assert.equal(done.message, 'Login successful.')
})

test('a CLI that exits non-zero fails the session and is not retried', async () => {
  const f = flow()
  f.created.start()
  const child = f.calls[0].child
  child.stdout.emit('data', Buffer.from(URL))

  const finished = f.created.submitCode('the-code')
  child.stderr.emit('data', Buffer.from('Failed to exchange authorization code\n'))
  child.emit('exit', 1)
  const outcome = await finished
  assert.equal(outcome.state, 'failed')
  assert.match(outcome.message, /Failed to exchange/)
  await assert.rejects(f.created.submitCode('again'), /failed, not waiting/)
})

test('starting a second login cancels the first so no CLI waits forever', async () => {
  const f = flow()
  f.created.start()
  const first = f.calls[0].child
  f.created.start()
  assert.equal(first.killed, true)
  assert.equal(f.calls.length, 2)
  assert.equal(f.created.status().state, 'starting')
})

test('a login nobody completes expires and kills the CLI', async () => {
  const f = flow({ loginTimeoutMs: 20 })
  f.created.start()
  const child = f.calls[0].child
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(child.killed, true)
  assert.equal(f.created.status().state, 'expired')
  assert.match(f.created.status().message, /no code was submitted/)
})

test('submitting without a login, or with an empty code, is refused', async () => {
  const f = flow()
  await assert.rejects(f.created.submitCode('abc'), /no login in progress/)
  f.created.start()
  f.calls[0].child.stdout.emit('data', Buffer.from(URL))
  await assert.rejects(f.created.submitCode('   '), /needs the code/)
})

test('cancel ends a pending login and is a no-op when idle', () => {
  const f = flow()
  assert.equal(f.created.cancel().state, 'idle')
  f.created.start()
  const child = f.calls[0].child
  assert.equal(f.created.cancel().state, 'cancelled')
  assert.equal(child.killed, true)
  // A cancelled session is terminal: a late exit must not resurrect it.
  child.emit('exit', 0)
  assert.equal(f.created.status().state, 'cancelled')
})

test('humanDuration keeps sub-minute timeouts readable', () => {
  assert.equal(humanDuration(20_000), '20 s')
  assert.equal(humanDuration(30 * 60 * 1000), '30 min')
})

test('the flow drives a real child process end to end (stub CLI, no browser)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-login-'))
  const stub = join(dir, 'claude')
  await writeFile(
    stub,
    [
      '#!/usr/bin/env node',
      `process.stdout.write('Opening browser to sign in. authorize: ' + ${JSON.stringify(URL)})`,
      "let buf = ''",
      "process.stdin.on('data', (chunk) => {",
      '  buf += chunk',
      "  const lines = buf.split('\\n')",
      "  buf = lines.pop() ?? ''",
      '  for (const line of lines) {',
      '    const code = line.trim()',
      "    if (code === 'good-code') { process.stdout.write('Login successful.'); process.exit(0) }",
      "    if (code !== '') process.stderr.write('Invalid code. Please make sure the full code was copied.')",
      '  }',
      '})',
      '',
    ].join('\n'),
  )
  await chmod(stub, 0o755)

  const created = createLoginFlow({
    config: { account: 'personal', claudeCommand: stub },
    home: HOME,
    loginTimeoutMs: 20_000,
  })
  try {
    created.start()
    assert.equal(await created.waitForUrl(10_000), URL)

    const rejected = await created.submitCode('bad-code')
    assert.equal(rejected.state, 'awaiting_code')
    assert.match(rejected.message, /Invalid code/)

    const done = await created.submitCode('good-code')
    assert.equal(done.state, 'done')
    assert.match(done.message, /Login successful/)
  } finally {
    created.cancel()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a CLI that exits 0 without an authorize URL is reported as a failure', async () => {
  const f = flow()
  f.created.start()
  f.calls[0].child.stdout.emit('data', Buffer.from('{"loggedIn":false}'))
  f.calls[0].child.emit('exit', 0)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(f.created.status().state, 'failed')
  assert.match(f.created.status().message, /without printing an authorize URL|loggedIn/)
})

test('a successful login reports the CLI success phrase, not the URL banner', async () => {
  const f = flow()
  f.created.start()
  const child = f.calls[0].child
  child.stdout.emit('data', Buffer.from(`visit: ${URL}`))
  const finished = f.created.submitCode('the-code')
  // Real banner and success share a stream line only in a stubbed CLI.
  child.stdout.emit('data', Buffer.from('Login successful.\n'))
  child.emit('exit', 0)
  assert.equal((await finished).message, 'Login successful.')
})
