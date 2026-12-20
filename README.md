![Account Switcher: switch the account, keep the chat. A Codex agent moves from a used-up account to another with /account, and the chat records the switch.](docs/preview.png)

# Account Switcher for Paseo

[![CI](https://github.com/dutchakdev/paseo-plugin-account-switcher/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/dutchakdev/paseo-plugin-account-switcher/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/paseo-plugin-account-switcher)](https://www.npmjs.com/package/paseo-plugin-account-switcher)

Use several Claude, ChatGPT/Codex and Cursor subscription accounts in Paseo. Choose an account for each agent, switch accounts in an existing chat, and see each account's usage limits.

Listed in the [Paseo plugin directory](https://paseo.sh/plugins/dutchakdev/account-switcher) and on [paseo.cafe](https://paseo.cafe/plugins/account-switcher/).

![Accounts in Paseo: two Claude accounts with their 5-hour and weekly limits and the start of a Codex account. Personal details are redacted.](docs/assets/accounts.png)

- **Sign in from Paseo.** Add an account, finish the official provider sign-in, and return to your chat.
- **Switch per agent.** The account chip opens a dialog on desktop or a bottom sheet on mobile. A chat changes account only through **Apply**, `/account name`, the switch button the chat offers when a limit runs out, automatic switching in that case if you turn it on, or automatic return from a reserve API key once a subscription has room.
- **Keep your setup.** Profiles separate credentials while sharing provider settings, skills, and session history.
- **Track account limits.** See used and remaining percentages, reset times, and freshness for every reported window.
- **See them in Paseo's own usage.** Signed-in Claude and Codex subscription accounts appear in Paseo's Usage view, and an agent's usage popover shows the account that agent runs on.
- **Carry on when a limit runs out.** For Claude and Codex, when a turn stops because its account's limit is used up, the chat offers a switch to an account with room and continues there. Switching automatically is opt-in.
- **Continue on an API key when subscriptions run out.** Add an official Anthropic or OpenAI API key as a reserve. With **Continue on an API key** on, new agents and chats move to a key only when every signed-in subscription is used up and return once a subscription has room. Keys bill per token and show no balance.
- **Switch from the keyboard.** Type `/account work` in a chat, or pick **Make “Work” the Codex default** in the Command Center (⌘K).
- **See it in the chat.** A line in the chat records applied switches, and why a new agent did not start on the default.
- **Use a default.** Choose the account used by new agents for each provider. For Claude and Codex, when the latest limits show it would fail, a new agent starts on another signed-in account instead.

## Requirements

- **Paseo 0.11.0 or newer**, including beta releases after 0.11.0, on a **macOS or Linux** daemon and on the connected client.
- **Node.js 22.12.0 or newer**, with npm.
- The official **Paseo** CLI and at least one of **Claude Code**, **Codex**, or **Cursor CLI** available to the daemon. A provider whose CLI is missing is skipped; after installing it, reload the plugin and select **Enable** in its section.
- Claude, ChatGPT, or Cursor subscription authentication, plus optional official Anthropic or OpenAI API keys added in Accounts. Custom base URLs, third-party endpoints, and host-environment authentication overrides are unsupported.

The plugin's Accounts screen supports the Paseo 0.20 SDK and existing clients. Paseo 0.20 requires Claude Code 2.1.326 or newer for sessions that use MCP servers.

The interface is in English. Reset dates use the viewing device's local time zone. See [installation](docs/installation.md) for remote hosts and [verification](docs/verification.md) for the scope of recorded testing.

## Install

Paseo plugins are trusted, unsandboxed code with the daemon user's access to files, processes, credentials, and network. Account Switcher reads your Claude, Codex and Cursor sign-ins to identify accounts and check their limits, and checking limits sends no model messages. The only message it sends to an agent is **Continue.**, after you switch from the row a used-up limit adds to the chat, or after an automatic switch that followed a failed turn. The commands below target the local daemon; for another host, see [remote daemons](docs/installation.md#remote-daemons).

On Paseo 0.11.0 or a later release, install the reviewed version from the plugin directory:

```sh
paseo plugin add dutchakdev/account-switcher
```

npm gets a new version before the directory approves it:

```sh
paseo plugin install npm:paseo-plugin-account-switcher
```

Paseo 0.8 to 0.10 and the 0.11.0 betas refuse the manifest's `icon` field. They can stay on 0.5.0, the last release for them, installed from GitHub. Paseo then runs the manifest's dependency and build steps on the daemon:

```sh
paseo plugin install dutchakdev/paseo-plugin-account-switcher --ref v0.5.0
```

To review or change the source first, install a [local checkout](docs/installation.md#install-a-local-checkout).

## First run

1. In Paseo, turn on **Settings → Plugins → Enable plugins**.
2. Check that `paseo plugin ls account-switcher` shows **running**, then open **Accounts** in the sidebar or **Accounts and limits** in the Command Center. An app without Paseo's current screen API shows the same Accounts through the older surface API.
3. Accounts lists the sign-ins your daemon already uses as **Current CLI · Claude**, **Current CLI · Codex** and, once Cursor is set up in Paseo, **Current CLI · Cursor**. A provider without its CLI has no Current CLI entry.
4. Turn on **Account switching** in Accounts. This is separate from Paseo's plugin switch: the plugin saves your original provider commands and points Paseo at its launchers. It leaves running chats alone, and turning it off restores the original commands.

Cursor accounts need a Linux daemon. First add a custom ACP provider with ID `cursor` in Paseo, as described in [installation](docs/installation.md#before-installing). Reload Account Switcher, then select **Enable** in its Cursor section.

## Add an account

Select **Add account**, choose a provider, name the account, and select **Add and sign in**. The official CLI runs in the background; the plugin opens a sign-in dialog without creating a terminal or workspace.

| Where you use Paseo | How to open sign-in |
| --- | --- |
| Desktop app | The dialog tries to copy the link. Paste it into your usual browser; **Copy link** retries copying. |
| Web or native mobile client | The dialog tries to open the browser. **Open browser** and **Copy link** remain available. |

If clipboard access is unavailable, expand **Show sign-in link** and copy its selectable text.

- **Claude:** finish on the provider's page. If it gives you an authorization code, paste the **complete code, including the part after `#`**, into **Authorization code** and select **Finish sign-in**.
- **Codex, Device code:** enter the displayed code on the provider's page. Use it from a phone or another computer.
- **Codex, In browser:** finish in a browser on the **daemon's computer**, because the callback uses localhost. From another device, cancel and choose **Device code**.
- **Cursor:** finish signing in on Cursor's page. No authorization code needs to be pasted back into Paseo.

After sign-in, the plugin verifies the account and refreshes its limits. To check again, open **Manage → Sign-in → Check**. An unverified account also has a visible **Check sign-in** button. Enter passwords only on the provider's official page.

Closing the dialog leaves **Continue sign-in** on the account. **Cancel sign-in** stops the process before releasing the profile. While sign-in is active, the account cannot be applied, made the default, or deleted. A failed start leaves the account available for **Retry sign-in** without creating a duplicate. Plugin reloads stop pending sign-ins; start again afterward.

### When a chat cannot switch to a signed-out account

Select **Check sign-in** on the account in the chat switcher. This checks the CLI again without applying a switch. For a signed-out Claude profile, the plugin also asks Claude Code to renew an expired token when possible. If the check succeeds, choose the account and select **Apply** when the chat is idle. Otherwise, Accounts opens.

- **Sign in** on an account already in use requires the same user and organization (Codex checks the workspace and member). The CLI signs in to a separate directory. Only a verified match replaces the active profile. Canceling or signing in as someone else leaves the original profile in place. Chats, pending selections and defaults keep their account. A running CLI picks up the new profile on its next start. Previous profile directories and saved sign-ins remain on the daemon until you remove the account. Once a profile has been recovered, use Account Switcher 0.13.0 or later on this daemon. Earlier launchers cannot open the new directory.
- **Confirm account for these chats** appears after signing in to a signed-out Claude profile that predates identity tracking. The old identity is unknown. Review the email, Claude organization ID and number of linked chats, including archived and pending ones. Confirm only if the displayed account should be used for those chats. Cancel to leave the existing profile untouched. The plugin verifies the identity again and remembers it for subsequent sign-ins.
- To pick up the new profile in a running chat, open the account chip, select **current · restart**, then **Restart on this account** when idle. This restarts the provider session and keeps chat history.
- **Add separate account** is available when a matching identity cannot be established, such as a Codex workspace without a recorded member or a profile with conflicting identity information. Give the new account a distinct name, sign in, then select it and **Apply** in the chats you need. No chats move automatically. To reuse the old profile directly, first switch away any chats still using it, including archived chats and unconfirmed launches.

If a Claude attempt stays on **Preparing sign-in…** after updating Claude Code, update Account Switcher to 0.11.2 or later, then cancel the attempt and sign in again. The plugin requests Claude Code's full sign-in link to verify that the pasted code belongs to the current attempt.

If Claude shows **sign-in unavailable** after a Mac restarts, open **Keychain Access** on the Mac running Paseo and unlock the **login** keychain. Allow Claude Code to read its credentials if macOS prompts, then select **Check sign-in** in Accounts. The plugin preserves the saved account and its agent bindings while access is unavailable.

If the chat’s **Account** window shows that switching is off, select **Enable switching** there. You can choose an account during a response and apply it after the turn finishes. You can also apply it after a turn ends in error, once any permission requests have cleared.

Claude limit checks run at most once every five minutes per profile. **Refresh** shows when another check is available. If Claude returns HTTP 429 for usage data, the plugin keeps the last verified reading and waits for the provider’s retry window. This delay is separate from the plan’s usage limit.

### API keys

Add an official Anthropic or OpenAI API key under a provider's **API keys** heading in Accounts by selecting **Add API key**, naming it, and pasting the key. Several keys per provider are allowed; adding the same key twice for one provider is refused.

- **Official endpoints only.** Keys are checked against the official `/v1/models` endpoints (`https://api.anthropic.com/v1/models` and `https://api.openai.com/v1/models`). Custom base URLs and third-party endpoints are not supported.
- **Where keys live.** A Claude key is stored in `<plugin data dir>/keys/<account id>` with mode `0600` in a `0700` directory and reaches the CLI only as `ANTHROPIC_API_KEY` at launch. A Codex key is handed to `codex login --with-api-key` over stdin and stored in that key profile's `auth.json`, whose `config.toml` sets `forced_login_method = "api"`. Keys stay on the daemon and never appear in logs, limits, or RPC outputs.
- **Paid per token, no balance shown.** Keys bill a card per token once any monthly credits are spent, and the plugin shows no credit balance or spend. Set a monthly spend limit in the [Claude Console](https://platform.claude.com/spending/spend-limits) or [OpenAI Platform](https://platform.openai.com/settings/organization/limits); on OpenAI also turn on **Enforce a hard limit**, or the limit does not stop requests. Enforcement can lag slightly, so spend can pass the limit a little (see [Set a spend limit](docs/installation.md#set-a-spend-limit)).
- **Reserve opt-in.** Under **When every subscription is used up**, turn on **Continue on an API key** (off by default; disabled while **Always use the default** is on or no default account is chosen, since fallback starts from the default). New agents and chats move to a ready key only when no signed-in subscription has room and at least one signed-in subscription is exhausted—a signed-out, signing-in, or unverified subscription does not count as used up. Ready keys follow in registry order, skipping any key whose `/v1/models` list lacks the agent's model.
- **Automatic return.** An agent moved onto a key through new-agent fallback, a failover button, or automatic failover moves back to a subscription as soon as a reading shows one has room, checked at the end of the agent's turn and whenever a new limits reading arrives, with no **Continue.** prompt. An agent you put on a key yourself (**Apply**, `/account`, or at creation) stays there.
- **Manage keys.** Key cards offer **Check**, **Replace key** (keeps bindings; running agents use the new key from their next start), **Rename**, and **Remove** (switch bound agents away first; deletes the key file and profile). Keys cannot be set as a provider's default, and they never appear in limits, the usage monitor, or Paseo's Usage view.

### Manage accounts

Open **Manage** for sign-in, limits, default, and rename actions. Each added account has a visible **Remove** button. Its confirmation explains any blockers and offers **Clear default** when needed. The host’s **Current CLI** entries explain why they cannot be removed. Account rows show identity, default status, and counts of current and pending agents.

### Default for new agents

A new Claude or Codex agent starts on its provider's default account. It starts on another signed-in account of the same provider only when the provider's own data shows the default would fail:

- an account-wide limit of the default, such as the 5-hour or weekly window, is at 100% and its reset time is still ahead. Limits of a single model, such as a weekly Opus limit, and extra paid usage do not count, and a full window without a reset time proves nothing;
- for Codex, the latest reading says ordinary usage is not allowed;
- for Codex, the latest reading of the default's plan does not offer the model chosen for the agent. This needs a model chosen explicitly at creation and listed by at least one account; aliases resolved later by Paseo are not checked;
- the official sign-in check says the default needs sign-in, or cannot confirm it.

The replacement is the account with the largest percentage left in its tightest account-wide window; accounts without limit data come after the measured ones. Percentages do not compare the size of different plans. If every signed-in subscription is used up and **Continue on an API key** is on, the agent starts on the first ready API key whose models include the agent's model, and moves back once a subscription has room. Otherwise, if every account is ruled out, the agent starts on the default, as before. API keys cannot be set as the default. Choosing an account for a chat yourself always takes precedence, and nothing changes when no default is set.

To keep the default binding for Claude or Codex, for example when one provider holds both work and personal subscriptions, choose **Always use the default** under that provider in Accounts. New agents then start on the default or not at all, as in 0.6.0, and a tool that names another account is refused. **Start on another account** is the initial choice; the control appears once a provider has a default and more than one account.

A new Cursor agent always starts on Cursor's default account, and is not created when that account needs sign-in or cannot be confirmed; Cursor has no fallback to another account.

Limits come from the plugin's last reading, so creating an agent does not wait for a provider's limits. It does run the official sign-in check for the default, and for each further account it tries.

To remove a managed account, clear its default and all current or pending selections first. Removal asks for confirmation. **Archived agents retain their account binding for resume**; restore and switch them before removing the account. **Current CLI** accounts cannot be removed.

### Start an agent on a chosen account

Choose **Account** before you send the first message. On supported clients the selector appears in the composer controls for drafts and **New workspace**. The picker lists signed-in accounts for the current host and provider. Select **Account** again to return to normal startup settings. The choice applies to that draft only. It leaves the provider default unchanged and respects **Always use the default**.

A tool that creates agents can name the account a new Claude, Codex or Cursor agent starts on: set `PASEO_ACCOUNT_SWITCHER_ACCOUNT` in the agent's environment to the account's name, as shown in Accounts, or its ID. With the Paseo CLI:

```sh
paseo run --provider codex --env PASEO_ACCOUNT_SWITCHER_ACCOUNT=Work "Review the open pull requests"
```

The named account is binding: the agent starts there or is not created, and the error says why. Limits do not move it to another account. You can name an API key too; an agent started on a key this way stays on it and is not returned automatically. A name must belong to exactly one account of the agent's provider; use the ID when two accounts share a name. Creation is refused when no such account exists, its sign-in is still in progress, the official sign-in check does not confirm it, **Always use the default** is on and the account is not the default, account switching is off for the provider, or the agent's provider is not Claude or Codex. The variable works only at creation: it reaches neither the provider CLI nor later sessions of the agent, and set in a provider's configured environment it selects nothing. The chat records the start when the account is not the default. Afterwards the agent behaves like any other: switching, and switching when a limit runs out, follow your settings.

On Paseo 0.16 and later, name the account when importing a provider session into Paseo for the first time:

```sh
paseo import <session-id> --provider claude --label 'account-switcher.account=Work'
```

The named account must be signed in and allowed by the provider's account switching settings. Paseo refuses the import if the plugin cannot select it. The label applies to the first import. Restoring an archived Paseo agent keeps its existing account.


## Switch an existing chat

1. Select the account chip beside the message field to open **Account** over the current chat.
2. Under **Switch to**, choose a verified account from the **same provider**. API keys appear after subscriptions marked **API key · paid per token**, and the composer chip shows **paid per token** while an agent runs on a key. The existing account stays marked **current**; the selected account is **pending**.
3. When the agent is idle and has no pending permission request, select **Apply “name”**.

<img src="docs/assets/account-dialog.png" width="420" alt="The Account dialog for a Claude agent: limits of its current account and the accounts it can switch to.">

### From the keyboard

Type `/account` in the message field followed by an account name, or `default` for the provider's default account. An account literally named **Default** takes precedence over the keyword. Names match without regard to case, and a unique beginning is enough: `/account sec` finds **Second**. Several matches or none report the accounts to choose from.

- When the agent is idle and nothing warns against the switch, `/account` applies it at once.
- While the agent is responding, or when the account's plan does not offer the agent's model, the account is selected and the switcher opens, where **Apply** and the warning are visible.
- `/account` alone, or the account already in use, opens the switcher.

The Command Center (⌘K) lists **Make “name” the Claude default**, **Make “name” the Codex default** and **Make “name” the Cursor default** for every signed-in account that is not already its provider's default.

### In the chat

The chat records the account in a quiet line:

- after an applied switch: *Account switched from Work to Second.* A switch made from a [failover row](#when-a-limit-runs-out-during-a-chat) is reported on that row instead.
- when a new agent did not start on the default: *Starting on Second: the default Work has used up a limit.* The other reasons are a plan without the agent's model, a default that needs sign-in, a default whose sign-in could not be checked, an account named at creation, and falling back to an API key (*Starting on the API key Backup: every subscription is used up.*). The line is written as the agent is created, before its CLI confirms the launch.
- when an agent returns from a reserve API key: *Back on Work: its limit reset.*

These lines live in the daemon's memory, like other plugin timeline rows: they stay through reconnects and refetches, but not a daemon restart. They are best effort: when the host refuses a line, the switch still stands and the plugin log records why.

You can select an account during a response, but it is **never applied automatically**. **Cancel selection** clears it. **All accounts** opens the full account list.

Apply reloads the agent through Paseo while preserving its native session ID. The plugin confirms the new account only after startup confirmation and successful reload. If a switch fails once the reload has started, it attempts to restore the previous account. A switch refused before that, for example because the agent is responding or the account needs sign-in, changes nothing, and the selection stays for a later **Apply**. **Account not confirmed** means the running account could not be established; select an account and apply again.

Plans differ in the models they offer. A free ChatGPT plan, for example, refuses a model that only paid plans have, and the agent's next message fails with `model_not_found`. For Codex, the plugin reads each account's models with its limits; when the selected account's plan does not offer the agent's model, the dialog says so before **Apply** and lists the models it does offer. Claude and Cursor do not report their models this way, so the dialog shows no such warning for them.

Different agents can use different accounts in parallel. Avoid sending from another client during Apply: Paseo's native reload has no atomic lock against a concurrent message, which could be interrupted.

## When a limit runs out during a chat

When a Claude or Codex turn ends because its account's limit is used up, the plugin reads the agent's account again. Codex reports such a turn as failed. Claude can report a limit interruption as completed. The plugin refreshes a full cached reading or checks the final Claude message ID against a recent native rate-limit event. The latter check reads at most the last 512 KiB of the current session transcript locally. It never sends transcript content to the usage endpoint. Quoted messages cannot trigger a switch. Provider cooldowns still apply, and a newer turn or changed session cancels a pending check. The chat gets a row only if the new reading proves the account is used up: an account-wide limit such as the 5-hour or weekly window is at 100% with its reset still ahead, or Codex reports that ordinary usage is not allowed. Other failures, such as a network error, a tool failure, a plan without the agent's model, or a limit of a single model, add nothing. A Claude account with extra usage turned on keeps answering past a full 5-hour window, paid from its monthly spend allowance; while that allowance has room, a completed Claude turn adds nothing. One used-up account gets one row: later turns on the same account before the same reset add none, and the next time it runs out it is offered again.

- With another account available: *Work's limit is used up until 18:00.* and a button **Switch to Second and continue**. The time is the latest reset among the used-up windows, in your local time zone; without a reset time from the provider, the sentence ends at *used up*.
- Without one: *Work's limit is used up until 18:00. No other account has room.*

The offered account is the one a new agent would try instead: a signed-in subscription of the same provider, not in the middle of a sign-in, not used up, and for Codex with a plan that offers the agent's model. If several qualify, the one with the most room is offered. When no signed-in subscription has room, at least one is exhausted, and **Continue on an API key** is on (with **Always use the default** off), the failover row offers a ready API key that fits the model, labeled *(API key, paid per token)*. Agents on **Current CLI** are included. An agent started while no Paseo app was open, by a schedule or `paseo run`, is included too: the plugin confirms its account from the launcher's startup receipt first. An agent whose account nothing confirms gets no row. Nothing is offered while account switching is off for that provider (**Account switching** in Accounts), and there is no failover away from an API key: keys have no limit readings, so a turn stopped by a provider spend limit shows the provider's own error in the chat.

The button switches the chat through the same checks as **Apply** and `/account` (the agent is idle, no permission request is pending, the new account is confirmed at startup), then sends the agent **Continue.** The row follows: *Switching from Work to Second…*, then *Switched from Work to Second.* If the switch is refused or fails, the row says *Could not switch to Second* with the reason:

- A refusal before the reload, such as an agent that is responding again, changes nothing and leaves no selection behind.
- A failure once the reload has started tries to restore the previous account, as with **Apply**.
- An offer that is out of date is refused: the chat has moved to another account since (*This offer is out of date: the agent now runs on Personal.*), or it already runs on the offered one.
- An unexpected error shows *The switch failed; the plugin log has details.* Its text, which can name files, goes only to the plugin log.

To skip the click, set **When a limit runs out during a chat** to **Switch automatically** under a provider in Accounts. The control appears for a provider with more than one account, and the default is **Offer a switch**. The chat then switches and continues by itself, and the row reads *Switched automatically from Work to Second.* (or, for an API key, *Switched automatically from Work to Backup (API key, paid per token). It moves back when Work's limit resets.*). After a completed Claude turn the plugin switches but does not send **Continue.**, because the turn may really have finished; the row reads *Switched automatically from Work to Second. Your next message runs on Second.* The plugin limits subscription-to-subscription switching to one automatic switch per turn and three per agent per hour, and never moves an agent back to an account it left within that hour; when a limit stops it, the chat shows the usual offer instead. Moves onto an API key are exempt from the hourly cap and the left-within-the-hour list, while keeping the one-switch-per-turn rule. An agent moved onto a key through a failover button or automatic switch returns to a subscription once a reading shows room—at the end of its turn or when the new limits reading arrives—with no **Continue.** prompt, and records *Back on Work: its limit reset.* Like the other chat lines, these rows live in the daemon's memory and are best effort.

## Read limits

Each subscription account shows all reported limit windows, including zero usage. Measured windows show used and remaining percentages and a reset countdown. Codex usage-based workspace plans show their monthly credit allowance as a limit, with the credits left; Claude enterprise seats show their monthly spend allowance the same way. Expand details for exact local reset times, durations, fetch/check timestamps, and windows without data. API keys have no limits or balance readings and are skipped by the usage monitor.

- Checks run every **5 minutes** in the background and every **minute** while Accounts or the switcher is open.
- **Refresh** requests new data for one account; the header refresh action covers all accounts. Provider retry delays still apply.
- Color thresholds are **80%**, **95%**, and **100%** used. Missing data stays **No data**, never an invented zero.
- Failed requests can retain the last confirmed values as **stale**. Required sign-in, errors, and freshness remain visible.
- A passed reset time triggers a new check; it does not imply that usage is already zero.

Monitoring sends no model messages. The official CLIs own authentication and token refresh; a native Codex limits request may refresh its token. A Claude access token expires when no Claude session uses the account for several hours. Before a limits check finds it expired, the plugin runs `claude -p /usage --no-session-persistence` under that account, at most every 10 minutes. This local command lets the CLI renew the token, with no model message and no saved session. **Sign in again** appears only when the CLI cannot renew it. See [monitor details](server/usage/README.md) for scheduling, identity verification, and cache behavior.

### In Paseo's usage

The plugin also reports Claude and Codex accounts to Paseo's own Usage view, as the source **Account Switcher**. A daemon without usage sources skips this; Accounts shows the same limits.

- It lists each managed Claude or Codex subscription account that is signed in, with its plan and limit windows. While **Account switching** is on for a provider, it also reports that provider's **Current CLI** login: Paseo skips its own local-login discovery for wrapper commands such as the plugin's launcher. Multiple copies of one login appear once. The Usage view prefers a verified sign-in and uses the saved account’s name when both copies are equally healthy. With account switching off, the **Current CLI** login and its saved copies are left to Paseo's own cards. Accounts that need sign-in or are in the middle of one, and API key accounts, stay out of the list.
- It shows the plugin's last reading and sends no request to a provider when you open the view. A reading marked stale in Accounts shows its last values in Paseo's view without the mark. A limit the provider names without a percentage or an amount (Claude lists a few) is left out, as Paseo's own cards leave it out.
- An agent bound to a managed account gets that account's profile directory in its session environment, so Paseo's usage popover for the agent reads the account the chat really runs on. The environment is set each time the agent's session opens (a new chat, a resume, or a switch), and only while account switching is on for the provider. For an API key account the profile is set the same way, but keys never appear in usage or Paseo's Usage view. Agents on **Current CLI** show the login Paseo uses by default.
- Known limitation: the Usage view can show one managed account twice. Once you open the usage details of an agent on a managed account, Paseo's own Claude or Codex source finds that login through the agent's session and can add its card, such as *Claude · you@example.com*, next to *Account Switcher · Work*. Both cards show the same account. Paseo keeps cards of different sources apart, so the plugin cannot merge them.
- Older Paseo releases that still discover the current CLI login through a wrapper may show it under both the built-in source and Account Switcher while account switching is on. Both cards refer to the same login; the plugin cannot merge cards from different sources.

## Update or remove

Plugin directory, npm, and Git installations update with `paseo plugin update account-switcher`, which shows the new revision and asks for approval.

Before setting up Cursor, back up the account registry if you might downgrade: versions without Cursor support cannot read it afterwards. See [update](docs/installation.md#update).

Before disabling or removing the plugin, turn off **Account switching** in Accounts to restore the original provider commands. Removal does not delete the separately stored account data. See [update and removal](docs/installation.md#update) for a local checkout, the full steps, and recovery.

## Scope

This project supports same-provider switching with subscription accounts. Switching is manual, except for the opt-in automatic switch for Claude and Codex after a turn stopped on a used-up limit. A tool can name the account a new agent starts on; that choice is the tool's, and the plugin itself never rotates accounts. Rotating accounts to spread usage, API-key authentication, and Claude-to-Codex transfers are outside its scope. Provider authentication and limit formats can change with CLI versions; unsupported data is shown as unavailable.

Cursor support relies on internals of the Cursor CLI. After a Cursor CLI update, until Account Switcher supports it, managed Cursor chats and sign-ins may be refused, or Cursor's workspace features such as diagnostics and codebase context may stop working in them; if an update renames the worker's socket, those features can use a worker another Cursor login already started. See [architecture](docs/architecture.md#accounts-and-profiles) for details.

Automated tests cover the implementation with synthetic accounts and provider responses. They do not establish real A → B → A switching, compaction, child-session behavior, or rewind for your accounts. Recorded checks and remaining live verification are in [verification](docs/verification.md).

## Other plugins by dutchakdev

- [Machine Cleaner](https://github.com/dutchakdev/paseo-plugin-machine-cleaner) finds orphaned Paseo worktrees, leftover plugin files, and developer caches for cleanup after confirmation.
- [Machine Status](https://paseo.sh/plugins/dutchakdev/machine-status) ([source](https://github.com/dutchakdev/paseo-plugin-machine-status)): load, memory, disk, the ports and processes your agents started, and Docker on the daemon's Mac, with dev-cache cleanup and confirmed process stops.
- [Mermaid](https://paseo.sh/plugins/dutchakdev/mermaid) ([source](https://github.com/dutchakdev/paseo-plugin-mermaid)): draws Mermaid flowcharts and sequence diagrams from chat messages and `.mmd` files, on desktop and mobile.
- [secure-input](https://paseo.sh/plugins/dutchakdev/secure-input) ([source](https://github.com/dutchakdev/paseo-plugin-secure-input)): agents ask you for secrets through a form, and each value lands in a short-lived file the agent moves without reading it.

## Documentation and contributions

- [Installation, updates, and troubleshooting](docs/installation.md)
- [Architecture, profile isolation, and stored data](docs/architecture.md)
- [Contributing and running checks](CONTRIBUTING.md)
- [Paseo plugin reference](https://paseo.sh/docs/plugins/reference)

Licensed under the [MIT License](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for bundled dependencies.

Paseo 0.19 requires Node.js `>=22.16.0` on the daemon. When a chat moves to another provider and has a binding to the previous one, the new provider starts on its Current CLI login. Choose an account for the new provider from the composer.
