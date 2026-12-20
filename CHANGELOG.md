# Changelog

## Unreleased

### Added

- Cursor account switching on Linux, with browser sign-in, defaults for new chats, switching an idle chat without losing its session, and per-account usage in Accounts and the chat switcher. Cursor appears in Accounts once it is set up in Paseo. Disabling or removing it in Paseo, a Cursor configuration that overrides its authentication, or a Cursor command that cannot run leaves Claude and Codex switching on.

### Changed

- Once Cursor is set up, versions without Cursor support cannot read the account registry. Back up `registry.json` before setting up Cursor; downgrading requires restoring that backup, which also rolls back settings and chat assignments made since.

## 0.14.0 - 2026-12-14

### Added

- Choose a starting account for a Claude or Codex chat on New workspace or in the draft composer on supported Paseo clients. The choice leaves your defaults unchanged.

- Refresh Claude usage after a verified rate-limit interruption even when the cached reading still shows room. Preserve the existing quota and activity checks.

## 0.13.0 - 2026-12-13

### Added

- Restore a managed Claude or Codex sign-in without moving chats first. The plugin verifies the user and organization in an isolated profile. For older signed-out Claude profiles without a recorded identity, review and confirm the account for linked chats.
- Check sign-in directly from a chat and restart an idle session on its recovered account. Existing chats, pending choices and defaults keep their account. Recovered profiles require Account Switcher 0.13.0 or newer.

### Fixed

- The Usage view prefers a verified account when copies of the same login have different sign-in states. Accounts cleans up its screen when the sidebar fails to register.
- Claude agents on a managed account keep the `CLAUDE_CODE_ENTRYPOINT` label Paseo starts them with (for example, `Paseo` from the optional entrypoint plugin) instead of reporting `sdk-cli`. Sign-in still runs without it.

## 0.12.0 - 2026-12-09

### Added

- Official Anthropic and OpenAI API keys can be added as reserve accounts alongside subscriptions under each provider's **API keys** section in Accounts, with **Check**, **Replace key**, **Rename**, and **Remove** actions. Keys are validated against the official `/v1/models` endpoints only (no custom base URLs); Claude keys live in `<plugin data dir>/keys/<account id>` (`0600` in a `0700` directory) and reach the CLI only as `ANTHROPIC_API_KEY` at launch, while Codex keys are saved through `codex login --with-api-key` over stdin into the key profile's `auth.json` with `forced_login_method = "api"` in `config.toml`. Keys stay on the daemon, cannot be set as the default, and never appear in limits, the usage monitor, or Paseo's Usage view.
- Per-provider **Continue on an API key** opt-in under **When every subscription is used up** (off by default, disabled while **Always use the default** is on). New agents and chat failovers move to a ready key whose models include the agent's model only when no signed-in subscription has room and at least one signed-in subscription is exhausted (a signed-out or unverified subscription does not open keys). Moves onto a key are exempt from the automatic-switch hourly cap and the left-within-the-hour list while keeping the one-switch-per-turn rule.
- Automatic return from a reserve API key once a limits reading shows a subscription has room, checked at the end of a turn and whenever a new reading arrives, with no **Continue.** prompt and a chat note (*Back on \<account\>: its limit reset.*). An agent placed on a key by the user (**Apply**, `/account`, or at creation) stays on it.
- Paid-per-token labeling across Accounts (**API key · paid per token**), the switcher, the composer chip (**paid per token**), and failover rows, with no balance or spend shown and spend-limit links to the Claude Console and OpenAI Platform. OpenAI keys need **Enforce a hard limit** turned on for the spend limit to stop requests (a limit alone does not stop requests); enforcement can lag, so spend can slightly exceed the limit.
- A key whose last check could not be completed is tried after verified keys, and a failed return from a key is not retried for 10 minutes. If **Continue on an API key** is turned off while a new agent's key is being checked, the agent starts on the default only when the default is signed in.
- Chat notes name an API key target as paid (**(API key, paid per token)** after its name), and `/account` lists key accounts as **(API key · paid per token)**.
- **Continue on an API key** needs a default account for the provider and shows **Choose a default account first.** until one is chosen.
- Returns from a key also cover agents whose launch was not confirmed yet or whose switch was rolled back. After a daemon restart they wait until Paseo next calls the plugin (an agent hook or an open Accounts or Usage view), so an idle key agent can spend one turn on the key first.

## 0.11.7 - 2026-12-07

### Fixed

- The Accounts screen compiles with the Paseo 0.20 SDK and keeps support for older clients.

## 0.11.6 - 2026-12-02

### Fixed

- Turning account switching back on releases old account reservations for stopped chats and keeps the account of any chat whose CLI is still running. A lost Paseo response no longer rolls back an account that the launcher may already be using.

## 0.11.5 - 2026-12-02

### Fixed

- Claude usage reads share a five-minute minimum interval across polling, Refresh, and chat activity. HTTP 429 shows a separate retry countdown and respects the provider’s retry window, including after a restart.

## 0.11.4 - 2026-12-02

### Fixed

- Accounts shows Claude sign-in recovery steps when macOS Keychain access is blocked, even when the limits check fails at the same time. A limits check blocked by unverified sign-in now asks you to check sign-in.
- A temporary failure to read Paseo provider settings no longer turns off account switching or clears pending launch confirmations. The current operation can be retried when the host responds.
- Enable account switching directly from the chat’s Account window. If the last turn ended in error, apply a new account once the agent has no active turn or pending permissions.

## 0.11.3 - 2026-12-02

### Changed

- Added compatibility coverage for Paseo 0.19.0-beta.1. Existing minimum Paseo versions still apply.
- After switching a chat to another provider, the composer shows the new provider's account and can switch to a managed account.

### Fixed

- The current CLI account and saved copies of that login no longer disappear from Paseo's Usage view and sidebar summary while account switching is on. The plugin reports that login when its launcher owns the provider, preferring a saved account's name without duplicating the login.

## 0.11.2 - 2026-11-30

### Fixed

- Claude sign-in advances past **Preparing sign-in…** when Claude Code defaults to a shortened sign-in link. Account Switcher requests the full link so it can verify that the pasted authorization code belongs to the current attempt.

## 0.11.1 - 2026-11-28

### Changed

- Verified Account Switcher with the Paseo 0.18 SDK and daemon, including the accounts and usage APIs.

## 0.11.0 - 2026-11-24

### Added

- Choose the account for a CLI import using the `account-switcher.account` label (#53).

### Fixed

- An agent no longer exits at once in a project that pins an old Node through mise, asdf or nvm (#58). The launchers began with `#!/usr/bin/env node` and took the first `node` on the agent's PATH, which could be too old to parse them. Each launcher is now a short shell script that runs the launcher bundle with the Node that runs the plugin; the provider CLI and its tools still see the project's PATH.
- The sign-in dialog says why it cannot start a sign-in for an account that agents still use: switch them to another account first (#55). Before, it said only "Could not start account sign-in. Check the provider CLI", which pointed at the wrong cause.

### Changed

- Paseo 0.16 and 0.17 checked: the plugin typechecks and passes its tests against their SDKs. Paseo 0.17 holds a message from an agent until the turn ends; the plugin sends its "Continue." only to an idle chat, so nothing changes.
- Development toolchain updated (Vite, Vitest, TanStack Query, semver).

## 0.10.2 - 2026-11-07

### Fixed

- An inaccessible macOS Keychain no longer makes a Claude account look signed out when its fallback file contains only metadata and empty tokens. The plugin preserves the last known identity, explains how to restore credential access, and keeps switching blocked until the official CLI confirms sign-in again.
- Checking a system CLI account no longer asks you to finish a browser sign-in that the plugin never started. Accounts distinguishes an unavailable sign-in check from a missing sign-in and gives the appropriate recovery steps.
- Account removal now explains all blockers before confirmation, including an account selected as the default, an active sign-in, and current or pending agent selections.

### Changed

- Accounts uses Paseo's settings cards, switches, adaptive selects, and modal dialogs. **Manage** replaces the expanding action menu, and each added account has a visible **Remove** button.
- Shorter account labels and status text, with fewer duplicate authentication messages and no empty limit details.

## 0.10.1 - 2026-11-04

### Changed

- The README and the plugin directory listing link to the author's other Paseo plugins.

## 0.10.0 - 2026-11-01

### Added

- The plugin follows the host's **Check usage** setting (Paseo 0.15 and newer). While it is off, the plugin makes no limit requests, does not offer a switch when a limit runs out, and Accounts says so.

### Changed

- Accepts every Paseo from 0.11.0 on, so a new Paseo release no longer needs a plugin release. Before, Paseo 0.15 refused to load the plugin.
- On Paseo 0.14 and newer, a switch reloads the agent through Paseo's SDK instead of starting the `paseo` CLI. A stale `PASEO_CLI` or a `paseo` that does not start can no longer fail a switch there.

## 0.9.0 - 2026-10-31

### Added

- A tool that creates agents can name the account a new Claude or Codex agent starts on, with `PASEO_ACCOUNT_SWITCHER_ACCOUNT` in the agent's environment set to the account's name or ID, for example `paseo run --env PASEO_ACCOUNT_SWITCHER_ACCOUNT=Work`. The named account is binding: the agent starts there whatever its limits, or the creation is refused with the reason, such as an unknown or ambiguous name, a sign-in in progress or not confirmed, **Always use the default** with another account as the default, account switching off for the provider, or a provider other than Claude and Codex. Given at creation, the variable never reaches the provider CLI, and the chat notes the start when the account is not the default. Switching later follows your settings as for any agent.

### Fixed

- An agent whose creation failed, for example because its CLI did not start, held its account for good: the account could not be removed or signed in again, even after a plugin reload. The next check now releases the account once 10 minutes have passed, no CLI of that launch still runs, and Paseo answers that the agent is gone. For an account held this way by an earlier release, the 10 minutes start when this version first checks it.
- An agent in a background workspace lost its account the first time Accounts refreshed, because Paseo's agent list leaves such agents out: the account could then be removed while in use, and the agent's next CLI start ran on the system login. A binding now goes only when Paseo answers that the agent itself is gone.

## 0.8.1 - 2026-10-30

### Added

- A banner for the README and the plugin directory, `docs/preview.png`, drawn from `docs/preview.svg`.

### Fixed

- Applying an account failed with *The native agent reload failed* when the `paseo` on the daemon's PATH was a link to the desktop app's executable, as older Paseo Desktop installs created: the plugin passed on its own `ELECTRON_RUN_AS_NODE`, so the app ran as plain Node. The reload now runs the CLI Paseo names in `PASEO_CLI`, the desktop app's bundled CLI, or `paseo` from PATH when that is unset or cannot start, without Paseo's runtime variables. The plugin log records why a reload failed.

## 0.8.0 - 2026-10-27

### Added

- Paseo's Usage view lists your signed-in accounts under the source **Account Switcher**, with each plan and limit window. It shows the readings the plugin already has and sends no provider request; a limit the provider names without any reading is left out, as in Paseo's own cards. The **Current CLI** accounts are not listed again, since Paseo's own cards show them. Accounts that need sign-in or are in the middle of one are left out. Known limitation: after you open the usage details of an agent on a managed account, Paseo's own Claude or Codex card for that login can appear next to the Account Switcher card, and the plugin cannot merge cards of different sources.
- When a turn stops because its account's limit is used up, the chat shows a row: *Work's limit is used up until 18:00.* and a button, **Switch to Second and continue**, or *No other account has room.* The plugin decides this from the account's limits, read again after the turn, never from the error text, so other failures add nothing. Codex reports such a turn as failed. Claude reports it as completed, so a completed Claude turn is read again only when the plugin's last reading already shows the account used up, and an ordinary turn costs no provider request; while the account's paid extra usage has room, which lets Claude answer past a full 5-hour window, a completed turn adds nothing. Each time an account runs out, the chat gets one row, not one per turn. The button switches with the usual checks (the agent is idle, no permission request is pending), sends the agent **Continue.**, and the row reports the outcome or the reason the switch failed. An offer that is out of date, because the chat moved to another account since or already runs on the offered one, is refused with that reason. A switch refused before the reload leaves no selection behind, and an unexpected error shows *The switch failed; the plugin log has details.* instead of its text. Agents on **Current CLI** are included, and so are agents started while no app was open, once the launcher's startup receipt confirms their account. Nothing is offered while account switching is off for the provider.
- **When a limit runs out during a chat**, a setting under each provider with more than one account in Accounts: **Offer a switch** (the default) or **Switch automatically**. Automatic switching happens once per turn, at most three times an hour for a chat, and never back to an account the chat left within that hour; otherwise the chat shows the usual offer. After a completed Claude turn it does not send **Continue.**, since the turn may really have finished; the row says *Your next message runs on Second.*

### Changed

- Accounts is registered with Paseo's screen API (`addScreen`, `addSidebarHeaderItem`) where the app has it, and with the older surface API where it does not. It looks and behaves the same.
- The development SDK is Paseo 0.11.4, the oldest supported release, instead of 0.8.0, so the typecheck now covers only the API that every supported Paseo has. The bundled launcher includes the reviewed 0.11.4 license text.

### Fixed

- Paseo's usage popover for an agent on a managed account showed the limits of the default login. The plugin now puts the account's profile directory in the agent's session environment, so the popover shows the account the agent runs on. This applies while account switching is on for the provider; agents on **Current CLI** are unchanged.

## 0.7.1 - 2026-10-27

### Changed

- Supports Paseo 0.14, including its betas. The manifest range adds `0.14.*`; Paseo 0.14 rejected the previous range, so the plugin would not install or load there.

## 0.7.0 - 2026-10-27

### Added

- The chat records the account in a quiet line: after an applied switch (*Account switched from Work to Second*), and when a new agent did not start on the default, with the reason. The lines are best effort and do not survive a daemon restart.
- `/account name` switches a chat's account from the message field, and `/account default` returns it to the provider's default. Names match without regard to case, and a unique beginning is enough; an account named Default wins over the keyword. The switch applies at once when the agent is idle; while it responds, or when the account's plan lacks the agent's model, the switcher opens with the account selected. `/account` alone opens the switcher.
- The Command Center (⌘K) offers **Make “name” the Claude default** or **the Codex default** for every signed-in account that is not already the default.
- A new agent no longer starts on a default account that would fail. When the latest readings show the default has used up an account-wide limit that resets later, Codex reports that ordinary usage is not allowed, its plan lacks the Codex model chosen for the agent, or the default needs sign-in, the agent starts on the signed-in account of the same provider with the largest percentage left. Limits of a single model and extra paid usage do not count. With every account ruled out, it starts on the default as before. A choice made for the chat still wins. To keep the default binding for a provider, choose **Always use the default** under it in Accounts.
- Limit windows record whether they stop the whole account, one model, or extra paid usage, and Codex readings keep the provider's `ordinaryUsageAllowed` verdict.

### Fixed

- Apply and `/account` apply only the account the user selected. If another client changed the selection in the meantime, the switch is refused instead of applying that other account.

## 0.6.0 - 2026-10-26

### Added

- The plugin directory shows the plugin icon on the listing. The manifest declares it as `assets/icon.png`, moved from `docs/assets/`, and the package check fails when the tarball lacks the icon the manifest names.

### Changed

- Requires Paseo 0.11 or newer, on the daemon and in the app. Paseo 0.8 to 0.10 and the 0.11.0 betas refuse a manifest with an `icon` field. Those versions can stay on 0.5.0: `paseo plugin install dutchakdev/paseo-plugin-account-switcher --ref v0.5.0`.

## 0.5.0 - 2026-10-26

### Added

- A Simplified Chinese overview, which the Paseo plugin directory shows to readers who choose Chinese.
- A plugin icon for listings, in `docs/assets/icon.png`.
- Before **Apply** on a Codex chat, the switcher warns when the selected account's plan does not offer the agent's model, which would make the next message fail with `model_not_found`, and lists the models that plan offers. The plugin reads each Codex account's models together with its limits.

### Fixed

- A Claude account left idle no longer shows **Sign in again** while its sign-in is confirmed. Its access token had expired with no Claude session to renew it, so the limits request was refused. Before a limits check, the plugin now lets the official CLI renew an expired token with `claude -p /usage --no-session-persistence`, at most every 10 minutes per account; it sends no model message and saves no session.

### Changed

- The package description names what the plugin does, which the plugin directory shows as its summary. The overview also lists the monthly credit and spend limits added in 0.4.0, and says that a failed switch restores the previous account.

## 0.4.0 - 2026-10-24

### Added

- Codex accounts on usage-based workspace plans, such as `enterprise_cbp_usage_based`, show their monthly credit allowance as a limit, for example "75% left" and "3,765 of 5,000 credits left".
- Claude enterprise seats show their monthly spend allowance as a limit, for example "Monthly spend" with "$487.50 of $500.00 left".

## 0.3.4 - 2026-10-22

### Changed

- The npm package ships `npm-shrinkwrap.json`, which fixes the exact version, source and integrity of its one runtime dependency, `@iarna/toml`. npm installs the same tree on every host, and the Paseo plugin directory can list the release.

## 0.3.3 - 2026-10-22

### Changed

- Supports Paseo 0.13, including its betas. The manifest range adds `0.13.*`; Paseo 0.13 rejected the previous range, so the plugin would not install or load there.

## 0.3.2 - 2026-10-17

### Changed

- Supports Paseo 0.12, including its betas. The manifest range adds `0.12.*`; Paseo 0.12 rejected the previous range, so the plugin would not install or load there.

## 0.3.1 - 2026-10-15

The first npm release since 0.2.0, so it also ships the changes listed under 0.3.0.

### Changed

- The npm package includes `OVERVIEW.md`, which the Paseo plugin directory shows on the plugin's page.
- npm releases are published from GitHub Actions with provenance, so you can trace a package version to the commit and workflow that built it.

## 0.3.0 - 2026-10-15

### Changed

- Claude Code and Codex are each optional: the plugin needs only one of their CLIs on the
  daemon. A missing provider is shown as unavailable instead of failing every request, its
  authentication settings no longer block the other provider, and enabling integration
  installs launchers only for providers whose CLI was found.

### Fixed

- Agent account switchers on Paseo 0.11.1: let the host assign subscription IDs,
  keep one directory observation across refreshes and pagination, and release it
  when the plugin stops.
- Account switches on Paseo 0.11.1: start the reloaded provider CLI, which the host
  now launches on first use, and wait briefly for its launch receipt instead of
  failing with `ENOENT` on `receipts/<agent>.json`.

## 0.2.0 - 2026-10-05

### Added

- Support for Paseo 0.10.x and 0.11.x, including beta releases.
- npm distribution as `paseo-plugin-account-switcher` for Paseo 0.9 and newer. The
  package ships the generated launcher and needs no build on the daemon host.

### Fixed

- Loading from an npm installation, where development dependencies are absent:
  `@getpaseo/client` types are now named through the plugin SDK entries.

## 0.1.0

### Added

- Separate Claude and ChatGPT/Codex profiles, per-agent selection, and defaults.
- Manual switching within an existing chat, with startup confirmation and rollback.
- Quota monitoring for active and inactive accounts, freshness indicators, reset
  times, and provider retry delays.
- An English Accounts screen and a composer modal for desktop and compact layouts.
- Browser and device-code sign-in through the official CLIs without terminal tabs;
  desktop link copying and manual Claude authorization-code submission.
- Isolated credentials with shared settings, skills, MCP configuration, and history.
- Build, typecheck, and regression checks for macOS and Linux.

This is a pre-release. See [verification](docs/verification.md) for tested behavior
and the remaining live multi-account checks.
