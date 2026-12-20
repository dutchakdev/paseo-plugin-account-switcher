# Architecture and data

[Back to the README](../README.md)

Account Switcher is an independent plugin for Paseo 0.11.0 and newer, including beta releases after 0.11.0. It uses public Paseo plugin and provider APIs; no Paseo core patch is required. The development SDK is pinned to 0.11.4, the oldest supported release, so typechecking shows the plugin uses only the 0.11 API. The screen API and the usage source are 0.11 APIs, so every supported release has them. The plugin still checks for them at runtime, falling back to the older surface API or skipping the usage source; on a supported host these checks are defensive and change nothing.

```mermaid
flowchart LR
  UI[Accounts screen and account modal] -->|Typed RPC| Controller[Daemon controller]
  Controller --> Registry[Account registry]
  Controller -->|Prepare and apply| Reload[Paseo agent reload]
  Reload --> Launcher[Account-aware launcher]
  Launcher --> CLI[Official provider CLI]
  Launcher -->|Startup receipt| Controller
  Controller --> Login[Background official CLI sign-in]
  Controller --> Monitor[Limits monitor]
  Monitor --> Native[Provider CLI or usage API]
  Monitor -->|Cached readings| Source[Usage source]
  Source --> PaseoUsage[Paseo Usage view]
  Controller -->|Session env| PaseoPopover[Paseo usage sources]
  Hooks[Agent turn hook] -->|Turn that may have hit a limit| Controller
  Controller -->|Failover row| Chat[Chat timeline]
```

## Runtime boundaries

- `index.client.tsx` and `client/` provide React Native UI, host-themed components, the composer chip, the host's modal, and the timeline rows. TanStack Query caches are scoped to the selected daemon.
- `client/screens.ts` registers the Accounts screen. It uses `addScreen` and, for the sidebar row, `addSidebarHeaderItem` with the host's `SidebarRow`; when the app lacks either, it uses the deprecated `addSurface` or `addSidebarItem` for that part. Each choice is a feature check on the app object, not a version comparison. The Command Center item opens the screen with `openScreen`, or `openSurface` on an app without it. Both paths show the same component.
- `index.server.ts` and `server/controller.ts` register RPCs, agent lifecycle hooks (`agent.create`, `agent.session_open`, `agent.created`, `agent.turn_ended`, plus `agent.turn_started`, `agent.closed`, `agent.permission_requested` and `workspace.created`, which only record the Paseo context), and the usage source. The controller owns profiles, login reservations, switching, integration, and monitoring.
- `shared/contracts.ts` defines validated RPC inputs, outputs, and public state. It does not import client or server runtime code.
- `server/launcher-main.ts` is bundled into a standalone Node launcher by `npm run build`. The generated `server/launcher-artifact.ts` is a build output, not a file to edit. At every start the plugin writes the bundle to `bin/launcher.js` and one shell script per provider, `bin/<provider>-launcher`, which runs the bundle with the plugin's own Node (`process.execPath`, with `ELECTRON_RUN_AS_NODE` under the desktop app) and names the provider. A `node` that a project pins on PATH never runs the launcher.

Plugins run with the daemon user's permissions. An account profile separates authentication; it is not an operating-system sandbox. Settings and session data are intentionally shared.

## Accounts and profiles

Claude and Codex have **system** accounts referencing their existing CLI homes. Cursor gets one when discovery finds an enabled `cursor` provider in Paseo. Managed accounts have separate homes; system accounts cannot be deleted. Ordinary settings are sourced from the provider home saved during command discovery, including supported `CLAUDE_CONFIG_DIR`, `CLAUDE_SECURESTORAGE_CONFIG_DIR`, and `CODEX_HOME` paths.

| Provider | Isolated per managed account | Shared with the source profile |
| --- | --- | --- |
| Cursor | `cursor/auth.json`, `cursor/cli-auth.json` for team/privacy state, and a worker socket | Normal `HOME` and `XDG_CONFIG_HOME`; settings, skills and `acp-sessions` under the shared `CURSOR_CONFIG_DIR` |
| Claude (subscription) | Credentials, OAuth identity metadata, and the profile-specific macOS Keychain namespace | Ordinary settings and MCP configuration; skills, commands, agents, plugins, rules, instructions, `projects`, and `file-history` |
| Codex (subscription) | File-based `auth.json` and OAuth identity metadata | Ordinary configuration and instructions; skills, rules, memories, plugins, sessions, archived sessions, writer locks, temporary session data, and SQLite home |
| API key (Claude and Codex) | Claude: key file `keys/<account id>` (`0600` in a `0700` directory), injected only as `ANTHROPIC_API_KEY` at launch; Codex: key stored via `codex login --with-api-key` over stdin in the profile's `auth.json` (file mode set by the Codex CLI, not by the plugin) with `forced_login_method = "api"` in `config.toml`; `apikey:` SHA-256 identity hash, last-4 `keyHint`, and stored `/v1/models` list | Same shared provider settings, skills, instructions, and session directories as a managed subscription profile |

Shared directories use links; selected configuration files are copied or merged when preparing a profile. Unchanged contents are not rewritten. Claude's profile-local project trust and history metadata are preserved while ordinary shared configuration is merged.

Managed environments remove authentication overrides and select the intended home. Conflicting host-level or provider-level API-key, provider, or endpoint settings are still rejected for every account (`assertSubscriptionEnvironment`); the only API key accepted is one stored by the plugin for official endpoints. For a Claude API key account, the launcher reads `keys/<account id>` after stripping `AUTH_ENV` and sets `ANTHROPIC_API_KEY` only for the child CLI process, refusing launch with *"The API key is unavailable; replace the key in Accounts."* if the file is missing or unreadable. Missing or redirected managed homes fail rather than falling back to another account. `setDefault` refuses API key accounts.
Cursor uses the Node preload in `server/cursor-runtime.ts` to redirect supported credential file calls and split `authInfo` and `privacyCache` out of the shared `cli-config.json`; writes to that file it cannot split are refused. Cursor and its tools keep the normal `HOME` and `XDG_CONFIG_HOME`; `CURSOR_CONFIG_DIR` stays shared so reloading can find the same ACP session. Other child commands do not inherit the account preload.

Cursor's own workspace worker receives the profile and an account-specific socket. A worker spawn with an unverified socket, and any other connection to Cursor's shared `worker.sock`, is refused. These hooks depend on Cursor's internal paths and Node APIs. A CLI that reads its credentials or config differently never confirms the launch, so managed launches, sign-in checks and sign-ins fail; credential writes through calls the preload does not redirect would reach the CLI's own login location. A worker socket under another name can still reach an existing shared worker, and a worker started another way is not detected.

Managed environments remove authentication overrides and select the intended home. Conflicting API-key, provider, or endpoint settings are rejected. Missing or redirected managed homes, and a managed Cursor profile whose credential folder or file is a symbolic link, fail rather than falling back to another account.

## Integration and switching

Enabling integration saves the original provider commands and configures Paseo to invoke the plugin's launchers. Discovery resolves the real CLI first, so launchers do not recursively invoke themselves. A provider whose CLI cannot be resolved is marked unavailable and keeps its Paseo command; the registry records which providers integration owns, so installing the missing CLI later leaves the others integrated until **Enable** adds it. Discovery fails only when no supported CLI resolves. The plugin checks command ownership again at runtime. External command changes disable integration and invalidate outstanding startup tokens; restoring the wrapper path alone does not re-enable it.

A disabled Cursor entry still pointing at its launcher keeps command ownership. Removing Cursor's entry from Paseo drops only Cursor's ownership and pending launches; its accounts remain manageable, and the other providers stay integrated. The provider ID must remain `cursor` with `extends: "acp"` to select Paseo's native Cursor adapter. The launcher forwards ACP messages unchanged.

An agent binding records its confirmed current account separately from its pending selection and requested launch account. **Prepare** changes only the selection. **Apply** verifies identity and idle state, reserves a launch token, and requests Paseo's native agent reload against the same daemon.

The launcher chooses the assigned profile and writes a startup receipt containing the matching account and launch token. The controller confirms the switch only after reload succeeds and the receipt matches. A failure after the binding enters `switching` triggers an attempt to restore the previous profile; a refusal before that point changes nothing. A failed rollback or interrupted switch leaves the account unconfirmed instead of displaying an assumed account.

Managed Cursor waits for the preload marker before forwarding ACP input and writing the receipt. The marker records access to the selected credential and config paths, not a successful read or authenticated session. Credentials lost after the readiness check can still leave the session failing with `Authentication required`.

A new agent's binding stays unconfirmed (`currentAccountId` null) until a receipt check confirms its launch account: the receipt names that account and launch token, and the agent's session is `idle` or `running`. `controller.snapshot` runs the check for every binding as the app polls `accounts.list`; `controller.accountOf` runs it for one agent when failover or a switch note needs that agent's account, so an agent started with no app open (a schedule, a heartbeat, `paseo run`) is confirmed too. For failover the check also accepts an agent in `error`: Paseo sets that status when a turn fails, before `agent.turn_ended` fires, and the launcher wrote the receipt when it started the CLI, so the receipt still names the account the agent started on. The two status lists are passed to the shared check explicitly.

Paseo reports no failed creation, so `reconcileDeletedAgents` treats a new agent's binding that never appeared as a creation under way until `creationOver` says otherwise. That takes two proofs. `CREATION_WAIT`, 10 minutes from `boundAt`, has passed, which covers the time until the CLI starts and reads the binding, because a CLI started after the binding is gone runs on the system login. And the launcher's receipt names no process that still runs, because a creation can hang with its CLI alive and using the profile; no receipt means no CLI started, and an unreadable one keeps the binding. A PID can pass to another process, after a reboot above all, so `receiptProcessRuns` does not count a process that started after the receipt was written. A binding from before `boundAt` existed starts its wait when first seen. A launcher that spent that long preparing the profile reads the registry again before it starts the CLI, and refuses if the binding is gone.

Any binding then goes only when Paseo answers null for the agent itself. The agent list is not enough: it leaves out agents in background workspaces, among others. An error from that lookup keeps the binding.

A provider default is assigned during interactive agent creation, unless the cached limits prove it would fail and the registry's per-provider `fallback` is on (the default; registries from 0.6 read as on). With `fallback` off, only the default is tried. When both `fallback` and `keyFallback` (off by default) are on (automatic fallback starts from the provider's default, so with no default the Accounts switch is disabled with "Choose a default account first."), API keys enter `launchOrder` only when `keysOpen` holds: no signed-in subscription of the provider is usable (`blocker` null) and at least one signed-in subscription is `exhausted`. A signed-out, signing-in, or unverified subscription does not open keys on its own, and a subscription ruled out only by `model` counts as not usable without counting as exhausted. When keys are open, ready keys (verified keys first, then those whose last check could not be completed) whose stored `/v1/models` list fits the requested model (when at least one account lists that model) follow in registry order ahead of a blocked default. Starting a new agent on a key through fallback sets `returnTo` on the binding to the default account and records a creation note with reason `key` (*Starting on the API key \<to\>: every subscription is used up.*). The `agent.create` hook stores the requested model in a private environment variable; Paseo passes that environment to the same agent's first `agent.session_open`, which has the agent ID, binds the agent and removes the variable before the CLI starts.

The creator can name the account instead, with `PASEO_ACCOUNT_SWITCHER_ACCOUNT` in the agent's environment (an account ID, or a name that exactly one account of the provider has, including an API key). `bindRequested` probes only that account and binds it regardless of limits (with `returnTo: null`, so a user-chosen key is never returned automatically), or refuses the creation: no such account, `fallback` off with another account as the default, a sign-in in progress (both checked again inside the registry change), an official probe that is not `ready`, integration off for the provider, or a provider other than Claude, Codex, or Cursor. The hook removes the variable from every session open, so neither the CLI nor a later session sees it. A value in a provider's configured environment joins after the hook, so it selects nothing and does reach the CLI. A binding made this way is like any other afterwards; its creation note gives the reason `requested` when the account is not the default.

```mermaid
flowchart TD
  A["agent.session_open, reason create"] --> R{"account named<br/>at creation?"}
  R -- yes --> Q{"fallback off,<br/>and not the default?"}
  Q -- yes --> X["refuse the creation"]
  Q -- no --> S["probe that account only"] --> H
  R -- no --> B{"default set?"}
  B -- no --> Z["no binding: the CLI's own sign-in"]
  B -- yes --> FB{"fallback on?"}
  FB -- no --> O["default only"] --> G
  FB -- yes --> C["launchOrder: cached limits + model"]
  C --> K{"keyFallback on and keysOpen:<br/>no usable subscription, at least one exhausted?"}
  K -- yes --> M["ready API keys fitting model in registry order<br/>(default first if unblocked, else last)"]
  K -- no --> D{"default exhausted, or plan lacks the model?"}
  D -- no --> E["default first, then subscription spares by room"]
  D -- yes --> F["subscription spares by room, unknown last, default last"]
  E --> G["probe sign-in or key in order"]
Cursor probes only its selected default or explicitly requested account. Its usage readings do not drive fallback or automatic switching.
  F --> G
  M --> G
  G --> H["bind the first ready account"]
```

The choice and each applied switch are recorded as `account-note` plugin timeline rows (`shared/timeline.ts`). A creation note is held until `agent.created`, which Paseo emits after `agent.session_open` once the agent's timeline exists. Rows live in the daemon's in-memory timeline and do not survive a daemon restart; a host that refuses a row only logs it.

Each limit window carries a `scope` from its parser: `account` for windows that stop every request (Claude `five_hour` and `seven_day`, Codex's main `rateLimits` bucket), `model` for a model's own limits, `spend` for extra paid usage. Exhausted means an account-scope window at 100% whose known reset time has not passed, which still holds for a stale reading because use within a window only grows until it resets; or a fresh Codex reading with `ordinaryUsageAllowed: false`. The plan's model list counts only from a fresh reading, and only for a model that at least one account lists. Room is the percent left in the tightest account-scope window still in effect. Only signed-in accounts without a sign-in in progress are spares. Its binding starts unconfirmed until startup is observed. Existing agents keep their bindings. Archived agents retain theirs for resume; cleanup of deleted agents requires a complete, successful agent listing.

From Paseo 0.14 the controller reloads through the SDK's `agents.ref(id).reload()`, which sends the same request as the CLI. On older hosts it runs `paseo agent reload` with the CLI named in `PASEO_CLI`, or with `paseo` from PATH when that is unset or cannot start, and removes the variables Paseo removes before it starts an outside command. A failed reload's exit code and stderr go to `console.error`; only the refusal reaches the chat.

Native reload preserves the native session ID, but does not offer an atomic idle-and-reload operation. Concurrent messages from another client remain a race that callers must avoid. Real switching, compaction, child sessions, and rewind require live acceptance beyond synthetic tests.

## Paseo usage and failover

Four parts connect the plugin's readings to Paseo's own usage UI and to the chat. Each keeps its rules in pure functions (`profileEnv`; `discoverAccounts` and `usageReport`; `failoverDecision` and `AutoFailoverGuard`; `returnTarget`) with a thin hook around them, so the rules are tested without a daemon.

### Session environment

Paseo's built-in usage sources find an agent's login from that session's launch environment: the Claude source from `CLAUDE_CONFIG_DIR` (it selects the Keychain entry), the Codex source from `CODEX_HOME/auth.json`. The launcher sets those variables only inside its own process, so Paseo would read the default login for every agent.

`server/session-env.ts` (`profileEnv`) gives the `agent.session_open` hook the same variable the launcher uses. For an agent whose binding names a managed account (`launchAccountId`, else `currentAccountId`) of the request's provider—including a managed API key account—with integration enabled for that provider, it returns `CLAUDE_CONFIG_DIR` or `CODEX_HOME` set to the account's home. For a subscription agent this lets Paseo's usage popover read the account the chat runs on. A key agent gets the same variable, but keys never appear in usage, and the plugin makes no claim about what Paseo shows for one. The system account, an agent without a binding, and a provider without integration get nothing, because there the CLI runs on the login Paseo already reads. The value is derived on every session open, so a switch, which reloads the agent, moves it with the binding. A failed registry read is logged and costs only this hint. The hook still removes the private model hint.

A managed home links the shared directories to the source home, so other reads of the variable by Paseo see the same settings and sessions.

For Cursor, `profileEnv` sets `XDG_CONFIG_HOME` to the managed home so Paseo's usage source finds its credentials. The launcher restores the original environment before starting Cursor.

### The host's Check usage setting

Paseo 0.15 adds a host setting that turns usage checks off, stored as `daemon.usage.enabled` in `config.json`. Paseo's own gate covers its usage requests but not this plugin's collector, so the collector reads the same value before each round and manual refresh. While it is off, the plugin requests nothing, keeps what it already read, and looks at no turn for failover, because an old reading is no proof that an account ran out. Only an explicit `false` counts, so a host without the setting stays on.

### Usage source

`server/paseo-usage.ts` registers a usage source named **Account Switcher** (`id: "account-switcher"`) when `server.registerUsageSource` exists, and does nothing otherwise. Its input is `{ accountId }`, a registry locator and never a credential.

- `discover` answers only the `global` scope: managed subscription accounts that are signed in, not in the middle of a sign-in, and with an `identityKey`. Accounts with `kind === "apiKey"` are skipped, so API keys never appear in Paseo's Usage view. While `integration.enabled` is true and `integration.providers` includes a provider, it also reports that provider's system login, since Paseo suppresses local-login discovery for wrapper commands. Managed accounts are considered first so a saved copy supplies its user-chosen name; otherwise the system account is the fallback. Identities are deduplicated within this source. When integration is off or does not own a provider, its system login and managed copies are left to Paseo's own source. The key is the Codex account ID, or a Claude identity with `claude:` written `claude-`. A value Paseo would refuse (a character outside `[A-Za-z0-9._-]`, or longer than 128) is replaced by a hash, so no email is exposed. The `session` scope still returns nothing; this change concerns only the host-wide list. Cursor usage is shown in Accounts and in the plugin’s chat account switcher.
- Known limitation: one managed account can appear twice in the Usage view. Paseo ids a report as `<source id>:<key>`, and its merge adds accounts found through agent sessions to the global list. With the session environment above, opening the usage details of an agent on a managed account lets Paseo's own Claude or Codex source find that login, so the view can show *Claude · email* next to *Account Switcher · Work*. The plugin keeps its source, since cards of different sources cannot be merged from a plugin.
- Older Paseo releases that discover local logins despite a wrapper can also show the current login once under the built-in source and once under Account Switcher while integrated. The plugin cannot merge reports across sources; it favors keeping the login visible when Paseo suppresses it.
- `fetch` maps the controller's cached snapshot and makes no provider request. `ok` and `stale` give an available report with the plan and one window per reading that has a percentage or a detail (Claude names some limits without data; Paseo's own sources leave those out too), a duration from the reported minutes, a `scope` for model windows, the reading's `detail` as a detail, and account-wide windows marked as the summary. `needs_auth` and `unavailable` give an error with a fixed short message.
- Window ids come from the quota's label, not from the response position. Paseo matches pinned windows by id, and the collectors' own ids are positions (`weekly_scoped:0`, `gpt-5.3-codex-spark:primary`) that shift when a provider reorders its response. The label names the quota; Codex's `· primary` or `· secondary` slot suffix is dropped. Two readings that name the same quota and period get `:2`, `:3` and so on, the only place order enters an id.

### Failover on a used-up limit

Paseo does not say why a turn failed, so the plugin decides from its own readings, not from text. Which turns it looks at depends on the provider. Codex reports a turn its limit stopped as `failed`. Claude reports it as `completed`: the Claude Agent SDK ends such a turn with a result of subtype `success` and `is_error` set, and Paseo's Claude provider maps every `success` result to `turn_completed` (0.11.0 through 0.14.0-beta.1). So `failed` turns of both providers are checked, and `completed` Claude turns too, behind a prefilter: `mayBeUsedUp` on the cached reading of the agent's account (an account-wide window full until a later reset, or `usageAllowed` false). An ordinary completed turn ends there without a provider request. On this path only, a spend-scope window with room left (`extraUsageLeft`: Claude's `extra_usage`, under 100%) also ends it, on the cached reading and again on the fresh one: with extra usage on, Claude keeps answering past a full 5-hour window. Failed turns and `blocker()` ignore spend windows. Canceled turns and completed Codex turns are ignored.

```mermaid
flowchart TD
  T[agent.turn_ended] --> K{failed, or completed on Claude?}
  K -- no --> Z[nothing]
  K -- yes --> P{integration on for the provider,<br/>no switch under way for this turn?}
  P -- no --> Z
  P -- yes --> W[accountOf: the agent's account,<br/>an unconfirmed launch confirmed by its receipt]
  W -- none --> Z
  W --> Q{completed: does the cached reading show the account<br/>used up, with no extra usage left?}
  Q -- no --> Z
  Q -- "yes, or a failed turn" --> R[read the account's limits and the agent again]
  R --> E{failoverDecision: is the account used up?}
  E -- no --> Z
  E -- yes --> C{another account would be tried first<br/>by launchOrder?}
  C -- no --> N[row: no other account has room]
  C -- yes --> A{automatic switching on<br/>and the guard allows it?}
  A -- no --> O[row: offer with a button]
  O -->|click: failover.apply| S
  A -- yes --> S[row: switching, then switchTo]
  S -- ok --> D[row: switched, then send Continue.<br/>not after an automatic switch on a completed turn]
  S -- refused or failed --> F[row: could not switch, with the reason]
```

- **Decision.** `server/failover.ts` (`failoverDecision`) returns `null` if the current account is an API key (keys have no limits readings, so there is no failover from a key; a turn stopped by a provider spend limit fails with the provider's own error). Otherwise it returns a decision only when the current account's blocker, from `selection.ts`, is `exhausted`: an account-wide window at 100% with a future reset, or a fresh Codex reading with ordinary usage not allowed. A plan without the model is not a limit and gives nothing. The replacement is the first account `launchOrder` would try instead of the current one, passing `keys: keyFallback[provider] && fallback[provider]`, so the rules for spares and API keys are those of a new agent. `resetsAt` is the latest end among the full windows.
- **The agent's account.** `controller.accountOf`, given the registry the hook already read, gives the binding's confirmed account, or confirms an unconfirmed launch by its receipt (the check described under switching), or, for an agent without a binding, its provider's Current CLI account. Nothing confirmed means no row. Here the receipt check accepts an agent in `error` as well as `idle` or `running`, since Paseo marks an agent `error` after a failed turn, before `agent.turn_ended` fires.
- **Evidence is read again.** The hook refreshes the account's limits and the agent in parallel, then reads the registry once more and returns if a switch started or the binding moved meanwhile (`boundAccount`, the registry half of `accountOf`). From that read to the row nothing awaits.
- **The row.** A plugin timeline item of kind `account-failover`, version 1, with the states `offered`, `none`, `switching`, `switched`, `auto`, and `failed` (`shared/failover.ts`). Its id is `account-failover-<agentId>-<turnId>`, and appending with the same id replaces the row, so one row follows the offer through to its outcome. Optional fields added without a version change, so older rows still render: `fromId` (the account the offer moves from), `toPaid` (true when the target is an API key, appending ` (API key, paid per token)` and, on automatic switches, *It moves back when \<from\>'s limit resets.*), and `resumes` (false when an automatic switch did not ask the agent to continue, adding *Your next message runs on \<to\>.*). `client/failover-row.tsx` draws it and calls `failover.apply` through the client handed in at registration, not through `useRpc`, because an app may draw timeline rows outside the plugin's RPC provider. The RPC accepts only a row id that starts with the agent's own prefix.
- **Once per exhaustion.** An `offered` or `none` row is appended once per agent, account and `resetsAt` while the plugin runs (an in-memory set, like the guard), so a Claude agent that keeps completing turns on a used-up account gets one row. A later exhaustion, with another reset or account, is offered again.
- **A stale offer.** The button passes the row's `fromId`. `failover.apply` refuses, and turns the row `failed` with the reason, when the agent now runs on another account or already runs on the offered one. A row without `fromId` gets only the second check.
- **The switch.** Button and automatic switching share one function: it appends the `switching` row, then runs `SwitchService.switchTo`, the same `prepare` and `apply` as `/account` in one step, which check the account's identity, that the agent is idle and has no pending permission request, and the launch receipt. Moving from a subscription onto an API key via `switchTo` records the subscription ID in `returnTo` (moving to a subscription or applying a user-chosen switch via **Apply** or `/account` clears `returnTo` to `null`). A refusal before the binding enters `switching` puts the binding's selection, status, error and launch token back as they were, and drops a binding the step created, so no selection the user never made stays pending; a failure after that point rolls back as **Apply** does. On success it rewrites the row, refreshes the new account's limits, and sends the agent `Continue.`, except after an automatic switch on a completed Claude turn, which may have finished for real; a prompt that cannot be delivered is only logged, because the switch stands.
- **What a failure shows.** The switch service's own refusals are `SwitchRefusal` errors, including those its controller dependencies raise (integration changing, agent not found, reload failed). Only their messages reach the row and the RPC; `failover.apply`'s own answers (another agent's row, a missing account, an unconfirmed or stale offer) are refusals too. Any other error, whose text can name files, shows *The switch failed; the plugin log has details.* and goes to `console.error`, including one from `failover.apply`'s checks before the switch starts (reading the registry, confirming the agent's account).
- **One at a time.** A set of agents with a switch in flight is claimed before any await. The hook ignores a turn reported again while a switch is under way, after its automatic switch, or while the binding is `switching`, so a repeated report cannot roll the row back to an offer.
- **Automatic switching.** The registry holds `autoFailover` per provider (off by default; registries from before it read as off), set by `accounts.auto-failover` from the setting in Accounts, which shows for a provider with more than one account. When on, an offer goes through `AutoFailoverGuard` first: one switch per turn, three per agent in a rolling hour, and never to an account the agent left in that hour. Moves onto an API key pass `exempt = true`: they still enforce one switch per turn and `hasTurn`, but are neither blocked by nor counted toward the three-per-hour cap or the left-within-the-hour list. The guard lives in memory and resets with the daemon. The switch is not awaited by the hook, because reloading the agent and waiting for its launch takes longer than Paseo waits for a hook; the row reports progress. When the guard refuses, the ordinary offer appears instead.

### Returning from a key

`server/key-return.ts` (`KeyReturn`) and `server/selection.ts` (`returnTarget`) move an agent back from a reserve API key once a subscription has room. Only bindings with `returnTo` set are eligible—those that reached a key through new-agent fallback, a failover button, or automatic failover. Any user-chosen switch (**Apply**, `/account`, `PASEO_ACCOUNT_SWITCHER_ACCOUNT`, or an import label) clears `returnTo` to `null`, so an agent the user placed on a key stays there.

```mermaid
flowchart TD
  T1["agent.turn_ended<br/>(outcome not canceled)"] --> C["KeyReturn.check"]
  T2["monitor stores a usage reading<br/>(controller.onReading)"] --> C
  C --> F{"binding on an API key (confirmed by current(),<br/>ready, or error after a rollback) with returnTo set<br/>and no return in flight?"}
  F -- no --> Z["stay on key"]
  F -- yes --> RT["returnTarget: launchOrder anchored on returnTo,<br/>keys excluded, cached ok or stale reading with blocker null"]
  RT -- none --> Z
  RT -- target --> RE{"re-read registry:<br/>still on same key and returnTo?"}
  RE -- no --> Z
  RE -- yes --> SW["SwitchService.switchTo<br/>(idle check, reload, receipt, clears returnTo; no Continue.)"]
  SW -- "busy, pending permission, or refused" --> Z
  SW -- ok --> N["append account-note: returned<br/>(Back on account: its limit reset.)"]
```

- **Triggers.** `KeyReturn.check` runs unawaited from `agent.turn_ended` (for that agent, on any outcome except `canceled`) and from `controller.onReading` (after each reading the usage monitor stores, checking every eligible binding). Because the monitor re-reads an account shortly after a reported reset time and `returnTo` is persisted in the registry, a return happens at the end of the agent's next turn, or when the usage monitor stores a new reading for a subscription while Paseo has given the plugin a context. **Restart limitation:** after a plugin or daemon restart there is no context until Paseo calls the plugin (an agent hook such as `agent.turn_started`, `agent.closed`, `agent.permission_requested`, or `workspace.created`, or an open Accounts or Usage view), so an idle key agent can spend one turn on the key before it returns.
- **Candidates.** Unconfirmed agents (a new agent whose launch receipt has not yet been confirmed, with `currentAccountId` null and `launchAccountId` a key) and rolled-back agents (`status` `error` with the key restored and `returnTo` untouched) are covered: `KeyReturn` resolves the account through the controller (`accountOf`, which confirms a pending launch from its receipt) and never touches a `switching` binding. Just before the switch it compares the binding with the one the target was computed from, and `switchTo` refuses if the owner changed it meanwhile.
- **Target selection.** `returnTarget` runs `launchOrder` over subscription accounts only, anchored on `returnTo` (falling back to the provider's default if `returnTo` was removed, or the first subscription). It picks the first signed-in subscription with positive evidence: a cached reading of status `ok` or `stale` whose `blocker` is `null` for the agent's current model. Without a reading the agent stays on the key.
- **Switch and note.** One return may be in flight per agent (`active` set). Before calling `SwitchService.switchTo`, `KeyReturn` re-reads the registry to confirm integration is still on and the binding still sits on the same key with the same `returnTo`. The switch sends no `Continue.` prompt, clears `returnTo`, and on success appends an `account-note` of kind `returned` (*Back on \<to\>: its limit reset.*). A busy agent, pending permission request, or switch refusal leaves the agent on the key for the next trigger; any other failure also pauses that agent's return attempts for 10 minutes (in memory). Reloading an idle agent shares the same concurrent-message race as **Apply**.

## Sign-in

The daemon runs the official provider CLI under the managed profile. Claude uses its native subscription login; Codex uses app-server login with browser or device-code mode. Cursor uses `cursor-agent login` in the browser and `status --format json` to verify identity. The plugin accepts only the expected official authorization URL formats and keeps temporary links and codes in memory.

A persisted reservation prevents another sign-in or account switch while a process may still use the profile. Completion requires the matching process receipt and an identity check. Cancel stops the process before releasing the reservation; uncertain termination keeps the account reserved for recovery. Reload cleanup stops active sign-ins.

The UI uses the public host modal and clipboard API. In the Electron desktop app, it keeps the Paseo 0.8-compatible copy-link flow: users paste the link into their ordinary browser. Web uses a new browser tab; native mobile uses React Native Linking. Automatic opening or copying is best effort, with explicit buttons and selectable text as fallbacks. Codex browser callbacks require a browser on the daemon machine; device-code login works from another device.

## Limits and identity

The monitor checks every subscription account every five minutes; API key accounts are filtered out by `quotaAccounts`, so no collectors run for keys and no cache entries are written for them. A visible UI renews a 90-second lease, reducing the interval to 60 seconds. A passed reset time schedules another check without fabricating new values. At most two account workflows run concurrently, with one per account. Provider backoff applies to manual refresh too; `Retry-After` takes priority and other retries increase to a maximum of 30 minutes.

API key accounts are validated on add, replace, and **Check** (`auth.check`) with `GET /v1/models` against the official endpoint only (`https://api.anthropic.com/v1/models` with `x-api-key` and `anthropic-version: 2023-06-01`, or `https://api.openai.com/v1/models` with `Authorization: Bearer`). HTTP 200 marks the key `ready` and stores the returned `models` list exactly (`[]` means the key serves no listed model, so it is skipped when the agent's model is known); a saved secret that is missing marks it `needs_auth`; 401/403 marks it `needs_auth`; any other status or network error marks it `error` while keeping the previous `models` list.

Codex limits come from a short-lived official app-server process using `account/read` and `account/rateLimits/read`. Claude uses the OAuth usage endpoint with the selected profile's credentials; on macOS, it follows that profile's Keychain/file precedence. Cursor calls its dashboard usage endpoint with the selected access token. No collector creates a model turn. Credential refresh is left to the official CLI: when identity verification for a limits check finds an expired Claude access token, it first runs `claude -p /usage --no-session-persistence` under that account, at most every 10 minutes per account, so the proof and the request cover the renewed token.

Identity checks bracket collection. The cache can retain stale data only when its identity remains verified; replacement or unknown credentials cannot inherit another account's limits. Restored disk data stays hidden until identity verification. Retry deadlines are in memory and reset when the monitor restarts.

The [monitor reference](../server/usage/README.md) documents credential fingerprints, token rotation, parsing, and scheduling in more detail.

## Stored data

The root is `$PASEO_HOME/account-switcher`, or `~/.paseo/account-switcher` by default. It contains the registry, managed profile homes, `keys/` for Claude API keys, generated launchers, startup/sign-in receipts, and the last-success limits cache. Plugin-created directories use `0700`; registry/cache files and Claude key files (`keys/<account id>`) use `0600`, and launchers use `0700`.

The registry includes account labels, `kind` (`"subscription"` or `"apiKey"`, defaulting to `"subscription"`), identity metadata (for keys: `identityKey` as `apikey:` plus the first 16 hex characters of the key's SHA-256, `keyHint` with the last 4 characters, `plan: "API key"`, `email: null`, and stored `models`), original commands, defaults, per-provider `fallback`, `autoFailover`, and `keyFallback` (default `false`) choices, and bindings (including `returnTo`, the subscription ID an agent left when moving automatically or through failover onto an API key, default `null`). Access and refresh tokens stay in provider-owned credential storage; Claude API keys stay in `keys/<account id>` and Codex API keys stay in the key profile's `auth.json` (with `forced_login_method = "api"` in `config.toml`). Keys and tokens are never written to `registry.json`, `usage-cache.json`, receipts, logs, error messages, CLI arguments, or RPC outputs. The sign-in RPC exposes only the temporary authorization information needed for that attempt.

Deleting a managed account removes its local profile and either its exact Claude Keychain item (for subscriptions) or its `keys/<account id>` file (for Claude API keys). Shared provider history remains. Removing the Paseo plugin installation does not remove this separate data directory. Back it up as private authentication-related data; do not attach it to public issues.

For a managed subscription, a successful sign-in check can record a private hash of the Claude email and organization or the Codex user and workspace. This requires both identifiers and no agent bindings, including pending switches and automatic returns from a paid key. The hash stays in the local registry across sign-out. A check on an already-bound legacy profile cannot establish the original subscriber. Re-signing in still requires switching agents away first.

The registry remains version 1. Older releases ignore extra object fields but reject Cursor provider values in accounts, bindings or integration ownership. Registries without Cursor records remain readable by the previous release; once Cursor is configured, downgrading requires a compatible backup. See [downgrade recovery](installation.md#update).
