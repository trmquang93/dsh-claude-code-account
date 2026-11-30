# @trmquang93/dsh-claude-code-account

Use a **Claude Code sign-in** (Claude Pro/Max subscription) as a DSH model provider.

Claude Code keeps its OAuth grant in the login keychain, one item per
`CLAUDE_CONFIG_DIR`. DSH's pi-ai adapter keeps its own copy of that grant in the
credential record `llm-pi-ai/<provider>` and refreshes it when it expires. This
plugin keeps both sides on the same rotating chain, so

- the account keeps powering DSH model requests (through the `anthropic` route)
  with **no second OAuth sign-in**, and
- the Claude Code CLI login keeps working after DSH refreshes the token,
  because the rotated grant is written back to the keychain.

It refreshes once when neither side holds a usable access token, and mirrors
whichever side already holds the fresher valid grant (so a refresh DSH performed
itself is repaired back into the keychain instead of being spent twice).

## Install

```sh
dsh plugin --profile <name> add @trmquang93/dsh-claude-code-account
```

The package ships prebuilt JavaScript, so the install runs no build script and
needs no permission. It declares a bundle: `dsh` appends it to the profile's
`dsh.profile.bundles` and applies its patch on the next boot. Signing in to
Claude Code first is optional — the plugin reports a missing login instead of
failing the boot.

## Prerequisite: the provider route

The route is configuration, not code. DSH's last patch layer — the profile's
own `$DSH_HOME/profiles/<profile>/cordis.patch.yml` — must list `anthropic`
under `llm-pi-ai.providers`. Keep the route key equal to the plugin's
`provider`:

```yaml
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      opencode-go:
        apiKeyEnv: OPENCODE_GO_API_KEY
      openrouter:
        apiKeyEnv: OPENROUTER_API_KEY
      anthropic:
        displayName: Claude Code (personal)
```

The plugin ships its own Claude model list (`models.json`) and serves it on the
route, so new models appear without waiting for the app's bundled pi-ai. A
`models` list set on the route in the profile wins over it.
Set the route's `displayName` to the account it is wired to; the plugin writes
the credential and never the route.

## Configuration

```yaml
- id: claude-code-account
  name: '@trmquang93/dsh-claude-code-account'
  config:
    account: default              # initial account: default → ~/.claude, any other name → ~/.claude-<name>
    provider: anthropic           # pi-ai route whose record this plugin owns
    accounts:                     # optional: name → config-dir map for non-standard directories
      office: .claude-office-2024
    configDir: /abs/dir           # optional: an absolute CLAUDE_CONFIG_DIR instead
    refreshLeadMs: 600000         # refresh when the access token is this close
    intervalMs: 300000            # how often the timer re-checks
    writeBack: true               # write rotated tokens back into the keychain
    claudeCommand: claude         # used for `claude auth status --json` metadata and the login flow
    loginTimeoutMs: 1800000       # how long a started login waits for its code
    stateFile: /abs/file.json     # optional: where the active account is remembered
                                  # (default $DSH_HOME/claude-code-account.json)
```

The account name selects the Claude Code config directory, and the directory
selects the keychain item:

| account | config dir | keychain service |
|---|---|---|
| `default` | `~/.claude` | `Claude Code-credentials` |
| any other name, e.g. `personal`, `work` | `~/.claude-<name>` | `Claude Code-credentials-<sha256(absolute dir)[:8]>` |
| any `configDir` | that directory | `Claude Code-credentials`, or the suffix above for a non-default directory |

That is exactly how Claude Code namespaces several logins in one keychain, so a
second login at `~/.claude-personal` resolves to its own suffixed item
(`sha256("<home>/.claude-personal")[:8]`).

## Use

1. Sign in to Claude Code for the chosen account: `claude auth login`, or
   `CLAUDE_CONFIG_DIR=~/.claude-personal claude auth login` for a second one.
2. Make sure the `anthropic` route is in the profile patch (above). DSH applies
   patch changes live with HMR.
3. Pick a Claude model in the model selector. The plugin has already mirrored
   the account's grant into `llm-pi-ai/anthropic`.
4. Ask `claude_code_account` (tool) or read the startup log line for the account
   email, plan and access-token expiry.

The tool returns no secret values:

```json
{
  "account": "personal",
  "configDir": "/Users/quangtran/.claude-personal",
  "keychainService": "Claude Code-credentials-6195afbc",
  "provider": "anthropic",
  "providerRegistered": true,
  "email": "trmquang@icloud.com",
  "subscriptionType": "pro",
  "accessExpiresAt": "2026-11-10T19:10:43.114Z",
  "accessExpiresInMinutes": 469,
  "source": "keychain",
  "recordConfigured": true
}
```

`action: "sync"` forces a reconcile pass (refreshing when needed).

## Account manager page

The plugin adds a **Claude accounts** entry to the Web sidebar. The page lists
every signed-in account (found under `~/.claude` and `~/.claude-*`) with its
email, plan and token lifetime, marks the active one, and has:

- **Use this account** — switches the `anthropic` route to that account.
- **Add an account** — type a name, press *Sign in*, open the Claude authorize
  link, approve in the browser, paste the code shown, press *Submit*. The new
  account becomes the active one; the others stay signed in.
- **Remove** — signs an inactive account out of Claude Code (after a
  confirmation): its keychain item and `.credentials.json` are deleted, so the
  Claude Code CLI using that directory is signed out too. Its settings and
  history stay. The active account cannot be removed; switch first.
- **Refresh token** — forces a token refresh for the active account.

The page talks to the plugin through the `claudeCodeAccounts/*` Typert Remotes
and never sees a token. The `claude_code_account` tool offers the same actions.

## Several accounts

Any number of Claude Code accounts can be signed in; DSH's `anthropic` route
uses one at a time, because it holds a single credential record. The plugin
config `account` is the account used on the first start; after that the choice
made with `switch` is remembered in the state file.

| call | what happens |
|---|---|
| `claude_code_account action:"login" account:"work"` | signs in a **new** account in `~/.claude-work` (see the login steps below); the active account keeps working meanwhile |
| `claude_code_account action:"submit_code" code:"…"` | finishes the login and makes that account the active one |
| `claude_code_account action:"list"` | every signed-in account (found under `~/.claude` and `~/.claude-*`) with email and plan; the active one is marked |
| `claude_code_account action:"remove" account:"work"` | signs an inactive account out (same as the page's Remove button) |
| `claude_code_account action:"switch" account:"personal"` | writes that account's grant into the `anthropic` record; the next model request uses it |

Switching first writes any refresh token DSH rotated for the outgoing account
back to its keychain item, so neither account needs a new login afterwards.
The record is replaced, never merged: a later expiry on the other account's
grant cannot overwrite the new account's keychain.

## Repairing a sign-in that lapsed (no terminal)

A refresh token lives about 30 days from the last refresh. When it is gone,
`sync` fails with `invalid_grant: Refresh token expired` and the account needs a
new OAuth grant. The tool drives that sign-in itself:

| step | call | what happens |
|---|---|---|
| 1 | `claude_code_account action:"login"` (optional `account`, `email`) | spawns `claude auth login` for that account (default: the active one) and returns `loginUrl` |
| 2 | open `loginUrl`, approve in the browser | Anthropic's consent page — it needs a signed-in browser, nothing can skip it |
| 3 | `claude_code_account action:"submit_code" code:"<the code shown>"` | writes the code to the CLI's stdin, waits for the exit, then activates the account and syncs its fresh grant into the record |
| — | `claude_code_account action:"cancel_login"` | abandons a pending sign-in (also implied by starting another one) |

The code goes to the CLI, never into a log or the tool output, and the login
expires after 30 minutes of no code. Nothing is typed in a terminal: the agent
opens the URL, reads the code off the page, and submits it.

## What can go wrong

- **The plugin owns `llm-pi-ai/<provider>`.** Signing out or signing in to the
  same route from the Models page writes the same record; the next timer pass
  restores the Claude Code account's grant. Use another route key (and another
  `provider` in this plugin's config) if the two must coexist.
- **A keychain write can be refused** when the login keychain's access control
  does not allow `security` to update the item; the sync then still updates DSH
  but the CLI keeps its old chain. The record reports the failure via
  `lastError`; re-enable the CLI by running `claude auth login` for the account.
- **An account that was never signed in** fails with an actionable
  `run "claude auth login"` message instead of silently leaving DSH keyless; use
  `action:"login"` to sign in from DSH instead.
- **macOS only for the keychain read.** Other platforms fall back to
  `<configDir>/.credentials.json`, which is where Claude Code stores its grant
  on Linux. Nothing else is platform-specific.
- **Claude Code must keep working with the account.** The plugin writes rotated
  tokens back, but if the account's refresh token has expired, both sides need a
  fresh `claude auth login` — `action:"login"` + `action:"submit_code"` does it.

## Release

```sh
npm test
npm publish        # publishConfig sets access:public and the public registry
```

Bump `version` first; `files` limits the tarball to the entry points, the patch,
the README and the LICENSE.

## Tests

`node --test test/` covers the decision logic (which side wins, when a network
refresh happens, write-back), the keychain-service naming, document merging, the
record shape, and the login driver (URL parsing through the CLI's ANSI/OSC-8
banner, the code reaching stdin once, refused codes, timeouts, retry and cancel),
all with injected fakes.

## Verify a mounted account

1. `claude_code_account` (tool) or the startup log line reports the account email,
   plan and access-token expiry; `action: "sync"` forces a reconcile.
2. The composer model menu (or `/model`) lists a **Claude Code (personal)** group
   once the `anthropic` route is configured.
3. Send a short prompt with a Claude model selected — the answer comes from the
   subscription, not an API key.
4. `CLAUDE_CONFIG_DIR=~/.claude-personal claude auth status` and a one-shot
   `claude -p "ok"` must still work: that proves the write-back preserved the
   CLI login.

