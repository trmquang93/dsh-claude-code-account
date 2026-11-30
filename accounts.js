/**
 * Which Claude Code accounts exist on this machine and which one DSH uses.
 *
 * DSH's `anthropic` route holds one credential record, so several signed-in
 * accounts take turns: exactly one is active, and the record always holds the
 * active account's grant. The choice is stored in a small state file next to
 * DSH's other plugin data so it survives restarts and profile patches.
 */

import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Where the active-account choice is stored.
 * @param {{stateFile?: string}} [config] - plugin config; `stateFile` overrides the location.
 * @param {string} [home] - home directory.
 * @returns {string} absolute file path.
 */
export function stateFilePath(config = {}, home = homedir()) {
  if (typeof config.stateFile === 'string' && config.stateFile.trim() !== '') return config.stateFile.trim()
  return join(process.env.DSH_HOME ?? join(home, '.dsh'), 'claude-code-account.json')
}

/**
 * Read the stored choice.
 * @param {string} file - state file path.
 * @returns {Promise<{active?: string, recordOwner?: string}>} empty when never written or unreadable.
 */
export async function readState(file) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch {
    // Never written: the plugin config names the account.
    return {}
  }
  const parsed = JSON.parse(text)
  const pick = (value) => (typeof value === 'string' && value !== '' ? value : undefined)
  return { active: pick(parsed?.active), recordOwner: pick(parsed?.recordOwner) }
}

/**
 * Store the choice. `active` is the account DSH should use; `recordOwner` is
 * the account whose grant the credential record currently holds.
 * @param {string} file - state file path.
 * @param {{active: string, recordOwner: string}} state - choice to store.
 */
export async function writeState(file, state) {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  await rename(temp, file)
}

/**
 * The account name Claude Code's config directory implies.
 * @param {string} dir - absolute config directory.
 * @param {string} home - home directory.
 * @returns {string|undefined} `default` for `~/.claude`, `<name>` for `~/.claude-<name>`, else undefined.
 */
export function accountNameForDir(dir, home = homedir()) {
  if (dir === join(home, '.claude')) return 'default'
  const prefix = join(home, '.claude-')
  return dir.startsWith(prefix) && dir.length > prefix.length ? dir.slice(prefix.length) : undefined
}

/**
 * Account names to look at: the configured ones, the active one, and every
 * `~/.claude-<name>` directory (how a second `CLAUDE_CONFIG_DIR` login is named).
 * Names that share one config directory appear once, first name wins.
 * @param {{accounts: Record<string, string>, resolveDir: (name: string) => string, active: string, home?: string}} input
 * @returns {Promise<string[]>} unique account names.
 */
export async function candidateAccounts({ accounts, resolveDir, active, home = homedir() }) {
  const names = ['default', active, ...Object.keys(accounts)]
  let entries = []
  try {
    entries = await readdir(home, { withFileTypes: true })
  } catch {
    // An unreadable home leaves only the configured names.
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('.claude-')) continue
    const name = accountNameForDir(join(home, entry.name), home)
    if (name !== undefined && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) names.push(name)
  }
  const seenDirs = new Set()
  const unique = []
  for (const name of names) {
    const dir = resolveDir(name)
    if (seenDirs.has(dir)) continue
    seenDirs.add(dir)
    unique.push(name)
  }
  return unique
}
