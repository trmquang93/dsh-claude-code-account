/**
 * Tests for several Claude Code accounts behind one DSH route: login adds an
 * account without touching the active one, switch moves the single credential
 * record to the chosen account, and the choice survives a restart.
 * Keychain, CLI, network and DSH services are faked.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { apply } from '../index.js'
import { keychainServiceFor } from '../sync.js'

const NOW = Date.now()
const HOUR = 3_600_000

/** A keychain document for one account whose access token lives `hours` more hours. */
function doc(tag, hours = 8) {
  return {
    claudeAiOauth: {
      accessToken: `access-${tag}`,
      refreshToken: `refresh-${tag}`,
      expiresAt: NOW + hours * HOUR,
      subscriptionType: 'pro',
    },
  }
}

/**
 * Build a plugin instance over a temporary home with fake keychain items.
 * @param {Record<string, object>} signedIn - account dir name (`.claude-x`) → keychain document.
 * @param {object} [config] - plugin config.
 */
async function setup(signedIn, config = { account: 'personal' }) {
  const home = await mkdtemp(join(tmpdir(), 'cca-'))
  const keychain = new Map()
  for (const [dirName, document] of Object.entries(signedIn)) {
    await mkdir(join(home, dirName), { recursive: true })
    keychain.set(keychainServiceFor(join(home, dirName), home), document)
  }
  const emails = {}
  const execFileImpl = async (command, args, options) => {
    if (command === 'security' && args[0] === 'find-generic-password') {
      const document = keychain.get(args[args.indexOf('-s') + 1])
      if (document === undefined) throw new Error('not found')
      return { stdout: JSON.stringify(document) }
    }
    if (command === 'security' && args[0] === 'add-generic-password') {
      keychain.set(args[args.indexOf('-s') + 1], JSON.parse(args[args.indexOf('-w') + 1]))
      return { stdout: '' }
    }
    if (command === 'security' && args[0] === 'delete-generic-password') {
      const service = args[args.indexOf('-s') + 1]
      if (!keychain.delete(service)) throw new Error('not found')
      return { stdout: '' }
    }
    if (command === 'claude') {
      const dir = options.env.CLAUDE_CONFIG_DIR
      return { stdout: JSON.stringify({ email: emails[dir.split('/').pop()] ?? 'x@example.com' }) }
    }
    throw new Error(`unexpected command ${command}`)
  }
  const records = new Map()
  const credentials = {
    readRecord: async (key) => records.get(key),
    modifyRecord: async (key, mutate) => {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
    },
  }
  let tool
  const provided = {}
  const ctx = {
    credentials,
    reflect: { provide: (key, value) => (provided[key] = value) },
    registry: new Map(),
    get: () => undefined,
    on() {},
    effect(fn) {
      fn()
    },
    inject(names, fn) {
      if (names[0] === 'tools') fn({ effect: (e) => e(), tools: { register: (def) => ((tool = def), () => {}) } })
    },
  }
  const stateFile = join(home, 'state.json')
  const spawned = []
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.stdin = { write: () => {} }
    child.kill = () => true
    spawned.push({ args, options, child })
    setImmediate(() => child.stdout.emit('data', 'https://claude.com/cai/oauth/authorize?state=s\n'))
    return child
  }
  const fetchImpl = async () => {
    throw new Error('the network must not be reached')
  }
  const mount = () => apply(ctx, { ...config, stateFile }, { home, execFileImpl, fetchImpl, spawnImpl, user: 'tester' })
  mount()
  // The startup pass runs in the background; wait for it to settle.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100))
  return { settle, provided, home, keychain, records, emails, run: (args) => tool.execute(args), stateFile, spawned, mount, cleanup: () => rm(home, { recursive: true, force: true }) }
}

test('list shows every signed-in account and marks the active one', async () => {
  const t = await setup({ '.claude-personal': doc('p'), '.claude-work': doc('w'), '.claude-ghost': undefined })
  t.keychain.delete(keychainServiceFor(join(t.home, '.claude-ghost'), t.home))
  const result = await t.run({ action: 'list' })
  assert.deepEqual(
    result.accounts.map((a) => [a.account, a.signedIn, a.active]).sort(),
    [['personal', true, true], ['work', true, false]],
  )
  await t.cleanup()
})

test('switch moves the shared record to the chosen account and keeps both keychains', async () => {
  const t = await setup({ '.claude-personal': doc('p'), '.claude-work': doc('w') })
  await t.settle()
  assert.equal(t.records.get('llm-pi-ai/anthropic').payload.access, 'access-p')

  const status = await t.run({ action: 'switch', account: 'work' })
  assert.equal(status.account, 'work')
  assert.equal(status.activeAccount, 'work')
  assert.equal(t.records.get('llm-pi-ai/anthropic').payload.access, 'access-w')
  // The previous account's grant is untouched in its own keychain.
  const personal = t.keychain.get(keychainServiceFor(join(t.home, '.claude-personal'), t.home))
  assert.equal(personal.claudeAiOauth.accessToken, 'access-p')
  assert.deepEqual(JSON.parse(await readFile(t.stateFile, 'utf8')), { active: 'work', recordOwner: 'work' })
  await t.cleanup()
})

test('switching saves a grant DSH rotated for the previous account back to its keychain', async () => {
  const t = await setup({ '.claude-personal': doc('p', 8), '.claude-work': doc('w') })
  await t.settle()
  // DSH refreshed inside the record: a later expiry and a rotated refresh token.
  t.records.set('llm-pi-ai/anthropic', {
    kind: 'grant',
    payload: { type: 'oauth', access: 'access-p2', refresh: 'refresh-p2', expires: NOW + 20 * HOUR },
  })
  await t.run({ action: 'switch', account: 'work' })
  const personal = t.keychain.get(keychainServiceFor(join(t.home, '.claude-personal'), t.home))
  assert.equal(personal.claudeAiOauth.refreshToken, 'refresh-p2')
  assert.equal(t.records.get('llm-pi-ai/anthropic').payload.access, 'access-w')
  await t.cleanup()
})

test('the record is never merged into the new account, even when its expiry is later', async () => {
  const t = await setup({ '.claude-personal': doc('p', 30), '.claude-work': doc('w', 2) })
  await t.settle()
  await t.run({ action: 'switch', account: 'work' })
  const work = t.keychain.get(keychainServiceFor(join(t.home, '.claude-work'), t.home))
  assert.equal(work.claudeAiOauth.accessToken, 'access-w')
  assert.equal(t.records.get('llm-pi-ai/anthropic').payload.access, 'access-w')
  await t.cleanup()
})

test('switch to an account that was never signed in fails and keeps the active one', async () => {
  const t = await setup({ '.claude-personal': doc('p') })
  await t.settle()
  await assert.rejects(t.run({ action: 'switch', account: 'work' }), /run action "login" with account "work"/)
  assert.equal((await t.run({ action: 'status' })).activeAccount, 'personal')
  assert.equal(t.records.get('llm-pi-ai/anthropic').payload.access, 'access-p')
  await t.cleanup()
})

test('login for a new account starts the CLI in that account\'s directory and leaves the active one alone', async () => {
  const t = await setup({ '.claude-personal': doc('p') })
  await t.settle()
  const result = await t.run({ action: 'login', account: 'work' })
  assert.match(result.loginUrl, /^https:\/\/claude\.com\/cai\/oauth\/authorize/)
  assert.equal(t.spawned[0].options.env.CLAUDE_CONFIG_DIR, join(t.home, '.claude-work'))
  assert.equal(result.activeAccount, 'personal')
  assert.equal(t.records.get('llm-pi-ai/anthropic').payload.access, 'access-p')
  await t.cleanup()
})

test('submit_code activates the account that was just signed in', async () => {
  const t = await setup({ '.claude-personal': doc('p') })
  await t.settle()
  await t.run({ action: 'login', account: 'work' })
  const pending = t.run({ action: 'submit_code', code: 'abc#def' })
  // The CLI stores the grant in the keychain, then exits successfully.
  await new Promise((resolve) => setImmediate(resolve))
  t.keychain.set(keychainServiceFor(join(t.home, '.claude-work'), t.home), doc('w'))
  t.spawned[0].child.stdout.emit('data', 'Login successful.\n')
  t.spawned[0].child.emit('exit', 0)
  const result = await pending
  assert.equal(result.activeAccount, 'work')
  assert.equal(t.records.get('llm-pi-ai/anthropic').payload.access, 'access-w')
  await t.cleanup()
})

test('the active account survives a restart', async () => {
  const t = await setup({ '.claude-personal': doc('p'), '.claude-work': doc('w') })
  await t.settle()
  await t.run({ action: 'switch', account: 'work' })
  t.mount()
  const status = await t.run({ action: 'status' })
  assert.equal(status.activeAccount, 'work')
  assert.equal(status.account, 'work')
  await t.cleanup()
})

test('an interrupted switch is completed by the next sync instead of corrupting the new account', async () => {
  const t = await setup({ '.claude-personal': doc('p', 30), '.claude-work': doc('w', 2) })
  await t.settle()
  // The state file says "work" but the record still holds personal's grant.
  await mkdir(t.home, { recursive: true })
  const { writeFile } = await import('node:fs/promises')
  await writeFile(t.stateFile, JSON.stringify({ active: 'work', recordOwner: 'personal' }))
  t.mount()
  await t.settle()
  const work = t.keychain.get(keychainServiceFor(join(t.home, '.claude-work'), t.home))
  assert.equal(work.claudeAiOauth.accessToken, 'access-w')
  assert.equal(t.records.get('llm-pi-ai/anthropic').payload.access, 'access-w')
  await t.cleanup()
})

test('the manager service backs the account page: overview, login, submit, switch', async () => {
  const t = await setup({ '.claude-personal': doc('p'), '.claude-work': doc('w') })
  await t.settle()
  const service = t.provided.claudeCodeAccounts
  assert.equal(service.typertRemote.namespace, 'claudeCodeAccounts')
  assert.equal(service.typertRemote.service, service)

  let view = await service.overview()
  assert.equal(view.active, 'personal')
  assert.deepEqual(view.accounts.map((a) => a.account).sort(), ['personal', 'work'])
  assert.deepEqual(view.logins, [])

  const started = await service.login('office')
  assert.equal(started.state, 'awaiting_code')
  assert.match(started.url, /^https:\/\/claude\.com/)
  view = await service.overview()
  assert.deepEqual(view.logins.map((l) => [l.account, l.state]), [['office', 'awaiting_code']])
  assert.equal((await service.cancelLogin('office')).state, 'cancelled')

  view = await service.switchTo('work')
  assert.equal(view.active, 'work')
  assert.equal(t.records.get('llm-pi-ai/anthropic').payload.access, 'access-w')
  await assert.rejects(service.login('../bad'), /invalid account name/)
  await t.cleanup()
})

test('remove signs an inactive account out, refuses the active one, and leaves the record alone', async () => {
  const t = await setup({ '.claude-personal': doc('p'), '.claude-work': doc('w') })
  await t.settle()
  const service = t.provided.claudeCodeAccounts
  // The fake keychain needs a delete command.
  await assert.rejects(service.remove('personal'), /active account/)
  const view = await service.remove('work')
  assert.deepEqual(view.accounts.map((a) => a.account), ['personal'])
  assert.equal(t.keychain.has(keychainServiceFor(join(t.home, '.claude-work'), t.home)), false)
  assert.equal(t.records.get('llm-pi-ai/anthropic').payload.access, 'access-p')
  await t.cleanup()
})
