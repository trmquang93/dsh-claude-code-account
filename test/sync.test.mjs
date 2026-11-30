/**
 * Unit tests for the Claude Code account sync core.
 *
 * The decisions under test are the ones that can silently break an account:
 * which side's grant wins, when a network refresh happens, and whether a
 * refresh is written back to both sides. Everything is injected, so the tests
 * need no keychain, no network and no running DSH.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import {
  applyGrantToDocument,
  chooseGrant,
  createAccountSync,
  freshestGrant,
  grantFromDocument,
  isUsable,
  keychainServiceFor,
  normalizeConfig,
  recordFromGrant,
  recordMatches,
  refreshGrant,
} from '../sync.js'

const HOME = '/Users/tester'
const NOW = 1_800_000_000_000

/** A Claude Code keychain document with one grant. */
function keychainDoc({ access = 'sk-ant-oat01-key', refresh = 'sk-ant-ort01-key', expires = NOW + 60 * 60 * 1000 } = {}) {
  return {
    claudeAiOauth: {
      accessToken: access,
      refreshToken: refresh,
      expiresAt: expires,
      refreshTokenExpiresAt: NOW + 30 * 24 * 60 * 60 * 1000,
      scopes: ['user:inference'],
      subscriptionType: 'pro',
    },
    mcpOAuth: { someServer: { accessToken: 'mcp-token' } },
  }
}

/** A DSH credential record holding the same grant shape pi-ai stores. */
function record({ access = 'sk-ant-oat01-rec', refresh = 'sk-ant-ort01-rec', expires = NOW + 60 * 60 * 1000 } = {}) {
  return { kind: 'grant', payload: { type: 'oauth', refresh, access, expires } }
}

test('keychainServiceFor maps the default profile to the bare service and others to its sha256 suffix', () => {
  assert.equal(keychainServiceFor(`${HOME}/.claude`, HOME), 'Claude Code-credentials')
  const expected = createHash('sha256').update(`${HOME}/.claude-personal`).digest('hex').slice(0, 8)
  assert.equal(keychainServiceFor(`${HOME}/.claude-personal`, HOME), `Claude Code-credentials-${expected}`)
  // A trailing slash is the same profile.
  assert.equal(keychainServiceFor(`${HOME}/.claude-personal/`, HOME), `Claude Code-credentials-${expected}`)
})

test('normalizeConfig resolves an account to its config directory and keychain service', () => {
  const config = normalizeConfig({ account: 'personal' }, HOME)
  assert.equal(config.configDir, `${HOME}/.claude-personal`)
  assert.match(config.keychainService, /^Claude Code-credentials-[0-9a-f]{8}$/)
  // The shipped default is the plain `claude auth login` profile, so a fresh
  // install works without naming a second CLAUDE_CONFIG_DIR.
  assert.equal(normalizeConfig({}, HOME).account, 'default')
  assert.equal(normalizeConfig({}, HOME).configDir, `${HOME}/.claude`)
  assert.equal(normalizeConfig({}, HOME).keychainService, 'Claude Code-credentials')
  // An unlisted, well-formed name is a new account in ~/.claude-<name>.
  assert.equal(normalizeConfig({ account: 'nobody' }, HOME).configDir, `${HOME}/.claude-nobody`)
  assert.throws(() => normalizeConfig({ account: '../etc' }, HOME), /invalid account name/)
})

test('grantFromDocument drops documents without a usable Claude Code grant', () => {
  const grant = grantFromDocument(keychainDoc())
  assert.equal(grant.type, 'oauth')
  assert.equal(grant.access, 'sk-ant-oat01-key')
  assert.equal(grant.subscriptionType, 'pro')
  assert.equal(grantFromDocument({}), undefined)
  assert.equal(grantFromDocument({ claudeAiOauth: { accessToken: 'x' } }), undefined)
})

test('chooseGrant prefers the valid grant and the later expiry among valid ones', () => {
  const usable = { type: 'oauth', access: 'a', refresh: 'r', expires: NOW + 30 * 60 * 1000 }
  const later = { type: 'oauth', access: 'b', refresh: 'r2', expires: NOW + 90 * 60 * 1000 }
  // Only the record is valid → record, even if the keychain grant exists.
  assert.deepEqual(chooseGrant({ keychainGrant: { ...usable, expires: NOW }, recordGrant: usable, nowMs: NOW, leadMs: 10 * 60 * 1000 }), {
    grant: usable,
    source: 'record',
  })
  // Both valid → the later expiry's chain wins.
  assert.deepEqual(chooseGrant({ keychainGrant: usable, recordGrant: later, nowMs: NOW, leadMs: 10 * 60 * 1000 }), {
    grant: later,
    source: 'record',
  })
  // Neither valid → chooseGrant answers "refresh", and freshestGrant names the chain.
  assert.equal(chooseGrant({ keychainGrant: usable, recordGrant: later, nowMs: NOW + 2 * 60 * 60 * 1000, leadMs: 10 * 60 * 1000 }), undefined)
  assert.deepEqual(freshestGrant({ keychainGrant: usable, recordGrant: later }), { grant: later, source: 'record' })
  assert.equal(chooseGrant({ nowMs: NOW, leadMs: 0 }), undefined)
  assert.equal(isUsable(usable, NOW, 10 * 60 * 1000), true)
  assert.equal(isUsable(usable, NOW + 25 * 60 * 1000, 10 * 60 * 1000), false)
})

test('applyGrantToDocument writes the grant back and preserves fields the sync does not own', () => {
  const doc = keychainDoc()
  doc.claudeAiOauth.expiresAt = NOW
  applyGrantToDocument(doc, { type: 'oauth', access: 'new-access', refresh: 'new-refresh', expires: NOW + 1000, scopes: ['user:inference', 'user:profile'] })
  assert.equal(doc.claudeAiOauth.accessToken, 'new-access')
  assert.equal(doc.claudeAiOauth.refreshToken, 'new-refresh')
  assert.equal(doc.claudeAiOauth.expiresAt, NOW + 1000)
  assert.deepEqual(doc.claudeAiOauth.scopes, ['user:inference', 'user:profile'])
  assert.deepEqual(doc.mcpOAuth, { someServer: { accessToken: 'mcp-token' } })
})

test('recordFromGrant/recordMatches compare the fields pi-ai refreshes', () => {
  const grant = { type: 'oauth', access: 'a', refresh: 'r', expires: NOW }
  const stored = recordFromGrant(grant)
  assert.equal(stored.kind, 'grant')
  assert.equal(recordMatches(stored, grant), true)
  assert.equal(recordMatches(stored, { ...grant, access: 'b' }), false)
  assert.equal(recordMatches(undefined, grant), false)
  assert.equal(recordMatches({ kind: 'api-key', key: 'k' }, grant), false)
})

test('refreshGrant exchanges the refresh token and keeps pi-ai margins', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    return new Response(
      JSON.stringify({
        access_token: 'sk-ant-oat01-new',
        refresh_token: 'sk-ant-ort01-new',
        expires_in: 28800,
        refresh_token_expires_in: 2592000,
        scope: 'user:inference user:profile',
      }),
      { status: 200 },
    )
  }
  const refreshed = await refreshGrant({ grant: { type: 'oauth', access: 'old', refresh: 'old-refresh', expires: 0, subscriptionType: 'pro' }, fetchImpl, nowMs: NOW })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].body.grant_type, 'refresh_token')
  assert.equal(calls[0].body.refresh_token, 'old-refresh')
  assert.equal(refreshed.access, 'sk-ant-oat01-new')
  assert.equal(refreshed.refresh, 'sk-ant-ort01-new')
  assert.equal(refreshed.expires, NOW + 28800 * 1000 - 5 * 60 * 1000)
  assert.deepEqual(refreshed.scopes, ['user:inference', 'user:profile'])
  assert.equal(refreshed.subscriptionType, 'pro')
})

test('refreshGrant surfaces a refused refresh as an error instead of storing a stale grant', async () => {
  const fetchImpl = async () => new Response('{"error":"invalid_grant"}', { status: 400 })
  await assert.rejects(
    refreshGrant({ grant: { type: 'oauth', access: 'a', refresh: 'r', expires: 0 }, fetchImpl, nowMs: NOW }),
    /token refresh failed with HTTP 400/,
  )
})

/** Wire a sync to fakes: a mutable keychain document, a record map and a network. */
function harness({ doc, hasDocument = true, stored, fetchImpl } = {}) {
  const initial = hasDocument ? (doc ?? keychainDoc()) : undefined
  const state = {
    doc: initial,
    writes: [],
    records: new Map(stored === undefined ? [] : [['llm-pi-ai/anthropic', stored]]),
    network: 0,
    claudeStatus: 0,
  }
  const execFileImpl = async (command, args) => {
    if (command === 'security' && args[0] === 'find-generic-password') {
      if (state.doc === undefined) throw new Error('item not found')
      return { stdout: JSON.stringify(state.doc) }
    }
    if (command === 'security' && args[0] === 'add-generic-password') {
      state.writes.push(args)
      const json = args[args.indexOf('-w') + 1]
      state.doc = JSON.parse(json)
      return { stdout: '' }
    }
    if (command === 'claude') {
      state.claudeStatus += 1
      return { stdout: JSON.stringify({ email: 'tester@example.com', subscriptionType: 'pro', planTier: 'pro', loginExpiresAt: '2026-12-01T00:00:00.000Z' }) }
    }
    throw new Error(`unexpected command ${command} ${args.join(' ')}`)
  }
  const credentials = {
    readRecord: async (key) => state.records.get(key),
    modifyRecord: async (key, mutate) => {
      const current = state.records.get(key)
      const next = await mutate(current)
      if (next !== undefined) state.records.set(key, next)
      return next === undefined ? current : next
    },
  }
  const network = async () => {
    state.network += 1
    return fetchImpl === undefined
      ? new Response(JSON.stringify({ access_token: 'sk-ant-oat01-fresh', refresh_token: 'sk-ant-ort01-fresh', expires_in: 28800, refresh_token_expires_in: 2592000 }), { status: 200 })
      : fetchImpl()
  }
  const sync = createAccountSync({
    config: { account: 'personal' },
    credentials,
    execFileImpl,
    fetchImpl: network,
    now: () => NOW,
    home: HOME,
    user: 'tester',
  })
  return { sync, state, credentials }
}

test('syncOnce adopts a usable keychain grant into DSH without touching the network', async () => {
  const { sync, state } = harness()
  const status = await sync.syncOnce()
  assert.equal(state.network, 0)
  assert.equal(state.writes.length, 0) // keychain already holds it
  const stored = state.records.get('llm-pi-ai/anthropic')
  assert.equal(stored.kind, 'grant')
  assert.equal(stored.payload.access, 'sk-ant-oat01-key')
  assert.equal(status.source, 'keychain')
  assert.equal(status.email, 'tester@example.com')
  assert.equal(status.recordConfigured, true)
})

test('syncOnce repairs the keychain from a DSH-rotated grant instead of refreshing a spent chain', async () => {
  const fresh = record({ access: 'sk-ant-oat01-rotated', refresh: 'sk-ant-ort01-rotated' })
  // The keychain still holds the pre-rotation grant: expired, while DSH's is valid.
  const { sync, state } = harness({ doc: keychainDoc({ expires: NOW - 1000 }), stored: fresh })
  const status = await sync.syncOnce()
  assert.equal(state.network, 0)
  assert.equal(state.writes.length, 1)
  assert.equal(state.doc.claudeAiOauth.accessToken, 'sk-ant-oat01-rotated')
  assert.equal(status.source, 'record')
})

test('syncOnce refreshes once and writes the rotated grant back to both sides', async () => {
  const { sync, state } = harness({ doc: keychainDoc({ expires: NOW - 1000 }) })
  const status = await sync.syncOnce()
  assert.equal(state.network, 1)
  assert.equal(state.writes.length, 1)
  assert.equal(state.doc.claudeAiOauth.accessToken, 'sk-ant-oat01-fresh')
  assert.equal(state.doc.claudeAiOauth.refreshToken, 'sk-ant-ort01-fresh')
  const stored = state.records.get('llm-pi-ai/anthropic')
  assert.equal(stored.payload.access, 'sk-ant-oat01-fresh')
  assert.equal(status.source, 'refresh')
})

test('syncOnce fails with an actionable error when the account was never signed in', async () => {
  const { sync } = harness({ hasDocument: false })
  await assert.rejects(sync.syncOnce(), /run `claude auth login`/)
  assert.match(sync.status().lastError, /run `claude auth login`/)
})

test('syncOnce writes nothing to DSH when the record already matches', async () => {
  const stored = record({ access: 'sk-ant-oat01-key', refresh: 'sk-ant-ort01-key', expires: NOW + 60 * 60 * 1000 })
  const { sync, state } = harness({ stored })
  const documentBefore = JSON.stringify(state.doc)
  await sync.syncOnce()
  assert.equal(JSON.stringify(state.doc), documentBefore)
  assert.equal(state.writes.length, 0)
})
