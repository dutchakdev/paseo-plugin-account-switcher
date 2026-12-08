# API keys as reserve accounts

Status: design, 2026-12-07. Approach A approved by the owner. Calls marked
**(designer's call)** were made during design and not explicitly decided by the
owner; check them while reading.

## Why

Both providers give the owner monthly API credits. Subscription limits (Claude
5-hour/weekly, Codex primary/secondary) run out; today the agent then waits for
the reset. The owner wants agents to continue on an official API key, spending
those credits, instead of stopping. Credits renew monthly, so unused credit is
lost; the key is a reserve, never the main path.

After the credits are spent the key keeps working and **bills the card**, like
any platform API key. Nothing in the plugin can see that moment.

Success: an agent whose subscriptions are used up keeps working on the key; it
goes back to a subscription as soon as one has room again; nobody pays for
tokens they did not expect to pay for.

## Goals

- An official Anthropic or OpenAI API key can be added per provider, as an
  entry next to subscription accounts. Several keys per provider are allowed.
- A key can be chosen like an account: switcher, **Apply**, `/account name`,
  `PASEO_ACCOUNT_SWITCHER_ACCOUNT` at creation.
- With a new per-provider opt-in, keys join the automatic choice as the last
  resort: new agents and failover reach a key only when the limits of every usable
  subscription ran out.
- An agent that reached a key automatically or through a failover offer
  returns to a subscription once one has room.

## Non-goals

- Third-party or self-hosted endpoints (OpenRouter, LiteLLM, z.ai, Bedrock,
  Vertex) and any custom base URL. Official endpoints only.
- Showing the credit balance or the money spent. A regular key cannot read the
  balance, and Paseo's `agent.turn_ended` hook carries no token usage or cost
  (`PluginTurnOutcome` and `AgentTimelineItem` in `@getpaseo/plugin` 0.11.4), so
  the plugin cannot count spend either. No estimate replaces the missing number.
- Admin API keys and organisation cost reports. Possible later; out of scope.

## Anti-goals

- **Silent card spend.** The feature fails if an agent quietly runs on a key
  after the credits are gone and the owner learns it from the bill. The real
  guard is the provider's own monthly spend limit, set in its console to the
  credit amount; the plugin must point at it plainly and never imply it
  controls spend itself.
- A key that looks like one more subscription. Every place a key appears says
  it is paid per token.
- A key becoming the default, so that all agents run on paid tokens by accident.

## Facts this design rests on

Checked, not assumed:

- Today the plugin rejects keys by design. `server/profiles.ts` (`AUTH_ENV`)
  strips `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, base URLs and related variables
  from the managed environment, and `assertSubscriptionEnvironment` refuses a
  launch when they are set. The README says "API keys are not supported".
- Codex CLI 0.174 supports `codex login --with-api-key`, reading the key from
  stdin into `CODEX_HOME`'s credential store. Managed profiles already set
  `cli_auth_credentials_store = "file"`, so the key lands in the profile's
  `auth.json`.
- `assertCodexSettings` accepts `forced_login_method` only when it is
  `"chatgpt"`. Checked with a fake key in a temporary `CODEX_HOME`
  (2026-12-08): `login --with-api-key` writes
  `{"auth_mode":"apikey","OPENAI_API_KEY":…}` to `auth.json` with mode 0600;
  `forced_login_method = "chatgpt"` makes `codex login status` report "Not
  logged in", and `forced_login_method = "api"` reports the key. A key profile
  therefore sets `forced_login_method = "api"`.
- Anthropic `GET /v1/models` lists models without creating a message: a free
  check that a key is valid. OpenAI has the same endpoint.
- Paseo's `agent.turn_ended` fires with the agent idle afterwards; the switch
  service (`SwitchService.switchTo`) already refuses a busy agent.
- Everything below `launchOrder` (bindings, receipts, `confirmLaunch`, rollback,
  `CREATION_WAIT`) knows only an account ID and a profile home, not how the
  profile authenticates.

## Approaches

**A. A key is another kind of account in the same registry. (Chosen.)**
Accounts gain a `kind`. A key account is a managed account with its own profile
home, so bindings, switching, receipts, failover rows, `/account` and the
creation env var work unchanged. New work is confined to where code reads
limits or identity: the usage monitor, `launchOrder`, the card, sign-in.

**B. A key as an optional reserve of one subscription account.** Rejected: a
key belongs to a console organisation, not to a subscription seat, so the
pairing is artificial; the key cannot be chosen directly; switching becomes
two-level (account, then key-or-not).

**C. One key per provider as a setting outside the registry.** Rejected: to
mark an agent as being on the key, return it, and note it in the chat it needs
a binding anyway, i.e. approach A rebuilt with fewer abilities.

## Design

### 1. Model

- `AccountSchema` gains `kind: "subscription" | "apiKey"`; registries without it
  read as `"subscription"`. Key accounts are `source: "managed"`.
- Public fields for a key: `email: null`, `plan: "API key"`, plus
  `keyHint` (`"…" + last 4 characters`). The key itself never leaves the daemon.
- `identityKey` for a key: `apikey:` + first 16 hex of SHA-256 of the key. Used
  to refuse adding the same key twice and to detect a replaced key.
- Stored key accounts also keep `models: string[] | null`, the model IDs the
  key's `/v1/models` answer listed (see section 4).
- Registry gains `keyFallback: { claude: boolean, codex: boolean }`, default
  `false` for both.
- Binding gains `returnTo: string | null` (default `null`): the subscription
  account the agent left when it reached a key without a user's explicit choice.

### 2. Adding a key

New RPC `accounts.add-key { provider, label, key }` → `Account`. The key is in
the input only; no RPC ever returns it.

1. Validate with `GET /v1/models` on the official host (Anthropic:
   `x-api-key` + `anthropic-version`; OpenAI: `Authorization: Bearer`).
   200 → continue. 401/403 → refuse ("The key was rejected."). Network error or
   other status → refuse ("Could not verify the key; try again."). A key that
   cannot be verified is not stored.
2. Refuse a key whose `identityKey` already exists for the provider.
3. Create the account and its profile (`prepareProfile`).
4. Store the key:
   - **Codex:** run the real CLI `login --with-api-key` with
     `CODEX_HOME=<profile home>` and the key on stdin. The key profile's
     `config.toml` is the source config with `forced_login_method = "api"`.
   - **Claude:** a file `<root>/keys/<account id>` with mode `0600` in a
     `0700` directory, on macOS and Linux alike **(designer's call, revised
     while planning)**. Keychain was the first choice, but a write from the
     Paseo daemon's own process context failed with `User interaction is not
     allowed` (-25308) on 2026-12-08: an unattended daemon cannot rely on
     Keychain, and keys exist for exactly the unattended case. The file gets
     the same protection Codex gives its own `auth.json` (mode 0600). The key
     never appears in argv (visible in `ps`), logs, receipts, the limits cache,
     or RPC output.
5. `authStatus: "ready"`.

### 3. Launch

- The launcher treats a key account like any managed account (path checks,
  `prepareProfile`, receipt), then:
  - **Claude:** after `buildAccountEnv` strips `AUTH_ENV`, set
    `ANTHROPIC_API_KEY` from the key file. A missing or unreadable file →
    refuse the launch with "The API key is unavailable; replace the key in
    Accounts."
  - **Codex:** nothing extra; `CODEX_HOME` points at a profile whose `auth.json`
    holds the key.
- `assertSubscriptionEnvironment` stays as it is for every account: a key or
  base URL in the daemon or provider environment is still refused. The rule
  becomes "the only key comes from the plugin's store, for official endpoints".
- `setDefault` refuses a key account: "An API key cannot be the default."

### 4. Choosing an account (`server/selection.ts`)

`launchOrder` gains the key accounts of the provider and the provider's
`keyFallback` flag:

- Keys never enter the room-sorted spares.
- **Keys open only when limits ran out (designer's call, from the owner's
  "when limits run out").** Keys enter the order only when no subscription of
  the provider is usable and at least one is `exhausted`. Usable means: stored
  `authStatus` ready, no `loginToken`, and `blocker(...)` null. A subscription
  that is signed out, being signed in, or whose live probe timed out is not
  proof that limits ran out, so it never opens a key on its own. A subscription
  ruled out by `model` counts as not usable but not as exhausted.
- When keys are open, signed-in keys follow in registry order and come
  **before** a default kept as last resort because it is blocked. Resulting
  order: `[keys…, blocked default]`. When keys are not open the order is
  exactly today's.
- With `keyFallback` off, keys are absent from the order.
- Because keys are absent unless the evidence opens them, `bindNewAgent`'s loop
  cannot fall through to a key because a subscription's probe failed.
- **A key's model list counts like a plan's (designer's call).** The
  `/v1/models` answer from add, **Check** and **Replace key** is kept on the
  account as `models: string[] | null` (non-secret) and fed to `blocker` the
  way `UsageSnapshot.models` is. The existing rule holds: a model counts only
  when at least one account lists it. A key that lacks the agent's model is
  never chosen, so an agent is not moved to a key whose every turn would fail.
- With **Always use the default** on (`fallback: false`), only the default is
  tried, as today; keys are not used. The Accounts UI says so next to the key
  setting.

Effects, with no further changes:

- A new agent reaches a key only when the limits of every usable subscription
  ran out and the opt-in is on. Its creation note gives a new reason `key` ("Started on the API
  key Backup: every subscription is used up.").
- `failoverDecision` picks `launchOrder(...)[first other than current]`, so with
  the opt-in on it offers or (with `autoFailover` on) applies the key when no
  subscription has room. With the opt-in off the row says no other account has
  room, as today.
- The owner's chosen behaviour ("switch by itself when I'm not watching") is
  `keyFallback` on together with the existing **Switch automatically**
  **(designer's call: two settings, not a new combined one)**. With only
  `keyFallback` on, new agents still start on the key automatically and a
  running chat offers the key with a button.

### 5. Returning to a subscription

`returnTo` is set to the account the agent left when it lands on a key through
new-agent fallback, the failover button, or automatic failover. It is cleared
by any user-chosen switch (**Apply**, `/account`, the creation env var) and by
the return itself. A key chosen by the user is never undone by the plugin.

An agent left idle on a key would spend its next turn there even after a
subscription reset, so the return has two triggers **(designer's call)**:

- **Turn end:** `agent.turn_ended` (any outcome but canceled) for the agent.
- **Monitor update:** after each usage reading the monitor stores, for every
  agent whose confirmed account is a key with `returnTo` set. The monitor
  already reads an account again within seconds of a reported reset, so idle
  agents return within seconds of the reset, before their next message.
  `returnTo` is persisted, so this also works after a daemon restart.

For either trigger:

1. From the cached readings and the agent's current model, take the first
   account `launchOrder` returns with `defaultId = returnTo`, keys excluded.
   That may be another subscription than `returnTo`.
2. Return only on positive evidence: that account has a reading
   (`ok` or `stale`) and `blocker(...)` is null. No reading → stay.
3. Switch with `SwitchService.switchTo`, not awaited from the hook or the
   monitor. No **Continue.** is sent. Timeline note: "Back on Work: its limit
   reset."
4. A busy agent, a pending permission request or a refusal leaves it on the
   key; the next trigger tries again. One return in flight per agent.

Reloading an idle agent nobody watches has the same documented race as
**Apply**: a message sent from another client at that moment can be
interrupted.

**`AutoFailoverGuard` and keys (designer's call).** The guard exists to stop
ping-pong between subscriptions on stale data. Moves onto a key need proof
that every usable subscription is exhausted, and moves off one need a reading
with room, so each step rests on a real provider event. Therefore moves onto a
key and returns from a key are neither blocked by the guard nor counted in its
three-per-hour cap or its "account left within the hour" list. "One switch per
turn" still holds.

From a key there is no failover: it has no readings, so `failoverDecision`
returns null. A key stopped by the provider's spend limit fails its turns with
the provider's own message in the chat.

### 6. Limits, sign-in check, Paseo usage

- The usage monitor skips key accounts (`quotaAccounts` filters them out): no
  collectors, no cache entries.
- **Check sign-in** on a key repeats the `/v1/models` call: 200 → `ready` and
  the stored `models` list is refreshed; 401/403 → `needs_auth` ("The key was
  revoked or rejected."); other → `error`, with the previous `models` kept.
- The Paseo usage source's `discover` leaves keys out.
- `profileEnv` sets the key profile's home for key agents too, so Paseo's usage
  popover does not show the system subscription for an agent that runs on a key
  **(designer's call; what Paseo then shows is a live check)**.

### 7. Replacing and removing a key

**Replace key (designer's call: keys get rotated and revoked, and removal is
blocked while agents use the key).** RPC `accounts.replace-key
{ accountId, key }` → `Account`. It runs the same validation as adding, refuses
a key already stored for another account, then swaps the stored key (Codex:
`login --with-api-key` again into the same profile; Claude: overwrite the
key file), sets the new `identityKey`, `keyHint` and `models`, and
increments `generation`. The account ID and its bindings stay. A Claude agent
that is already running keeps the old key in its process environment until its
next launch; whether a running Codex picks up the new `auth.json` is a live
check. The card says: "Running agents use the new key from their next start."

**Remove** has the same blockers as an account (bound agents, default). Removal
deletes the key file and the profile home. A binding whose
`returnTo` names a removed account falls back to `launchOrder` with the
provider's default as `defaultId`.

### 8. UI

Accounts screen, inside each provider section, after the subscription cards:

```
Claude
  [card] Work      · Max · 5-hour 72% · weekly 40%
  [card] Personal  · Pro · 5-hour 100% until 14:30
  API keys
  [card] Backup    · API key · paid per token · …a1b2 · Key valid
         Balance not available. Set a monthly spend limit in the Anthropic
         Console to your monthly credits.
                              [Check] [Replace key] [Rename] [Remove]
  [Add API key]
  When every subscription is used up   [ Continue on an API key  ○ ]
    New agents and chats move to a key only when no subscription has room,
    and come back when a limit resets. Keys bill per token.
```

- **Add API key** modal: name, secure text field, the spend-limit note with a
  link to the provider console's limits page (exact URL verified at build
  time), **Add** / **Cancel**. Errors from validation shown inline.
- No limit bars on key cards. No **Make default** action on keys.
- Switcher: keys listed after subscriptions with a "paid" tag. The composer chip
  of an agent on a key carries the same tag.
- Failover row whose target is a key: "Switch to Backup (API key, paid per
  token) and continue". After an automatic switch to a key: "Switched to Backup
  (API key, paid per token). It moves back when Work's limit resets."
- The `keyFallback` setting appears only for a provider with at least one key;
  disabled with an explanation while **Always use the default** is on.
- Command Center: no "Make default" item for keys.

### 9. Where an agent helps

- A tool that creates agents can already put one on a key with
  `PASEO_ACCOUNT_SWITCHER_ACCOUNT=<key name>` (approach A gives this for free);
  such a binding is a user choice and is never returned automatically.
- No agent tool for spend or balance: the plugin has no such data, and an
  estimate would break the "no invented numbers" rule.
- No system-prompt hint telling the agent it runs on paid tokens: it would
  change agent behaviour on a guess about what the owner wants
  **(designer's call)**.

### 10. Security

- The key enters once, through `accounts.add-key`, over the Paseo client
  connection. It is never returned, logged, cached, written to receipts, or
  passed in argv.
- Error messages name no key and no file path (existing `SwitchRefusal` /
  `LauncherError` discipline).
- Tests and fixtures use obviously fake keys only.

### 11. Documentation

Same change set: README, OVERVIEW (and zh-CN), `docs/architecture.md`
(accounts, selection diagram, failover diagram, return), `docs/installation.md`
(adding a key, the spend limit), CHANGELOG. Remove "API keys are not supported";
state what keys do and do not do (no balance, no spend control).

### 12. Verification

Unit tests (Vitest, existing style):

- `launchOrder` and `failoverDecision` with keys: opt-in off/on, fallback off,
  blocked default, keys never in room sort, several keys in registry order.
- Keys stay closed when a subscription is only signed out, signing in, or
  unverified; open when every usable one is exhausted; a `model`-blocked
  subscription is not usable but does not open keys alone; a key without the
  agent's model is skipped.
- The return decision: `returnTo` set/unset, no reading, stale reading with
  room, blocked target, target plan without the agent's model, busy agent,
  pending permission, both triggers (turn end, monitor update), one return in
  flight per agent.
- `AutoFailoverGuard`: moves onto and off a key neither blocked nor counted;
  subscription-to-subscription behaviour unchanged.
- `accounts.replace-key`: validation, duplicate refusal, `generation`
  increment, bindings kept.
- `returnTo` cleared by Apply, `/account`, creation env var.
- Launcher env for a Claude key account; refusal when the key is unavailable;
  daemon-level `ANTHROPIC_API_KEY` still refused.
- Key profile `config.toml` without the ChatGPT-only login setting.
- `accounts.add-key` round-trip through its Zod schema; key absent from every
  RPC output and from the usage cache.
- `setDefault` refuses keys; `discover` omits keys.

Live checks before release:

- Claude Code under Paseo (Agent SDK, non-interactive) uses `ANTHROPIC_API_KEY`
  from the env without asking for approval.
- Codex with an API-key `auth.json` in a managed profile starts, and
  `codex app-server` is not called for it.
- A full cycle: subscription used up → automatic switch to the key → limit
  reset → return of an idle agent within seconds, and of a busy one at its
  turn end.
- Whether a running Codex agent picks up a replaced key without a reload.
- What Paseo's usage popover shows for an agent on a key.

## Left to the builder

- Exact provider console URLs for the spend-limit link.
- RPC naming beyond `accounts.add-key`, and whether **Check** reuses
  `auth.check`.
- How the `key` creation reason and the return note are worded in
  `shared/timeline.ts`, within the copy above.
- Ordering of the work. The open WIP branch for #55 touches login and usage;
  this feature should start from `main` after #55 lands.
