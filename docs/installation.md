# Installation and maintenance

[Back to the README](../README.md)

## Before installing

Account Switcher runs on the machine hosting your Paseo daemon. Its UI appears in connected Paseo clients; credentials and provider processes stay on the daemon.

Use a macOS or Linux daemon, Paseo **0.11.0 or newer** on both daemon and client, and Node.js **22.12.0 or newer**. Beta releases are included: Paseo also checks a prerelease against its stable core version, so a beta of any release after 0.11.0 satisfies the manifest's `>=0.11.0` range. The exception is the 0.11.0 betas: they predate the manifest `icon` field and refuse the manifest. Paseo 0.8 to 0.10 refuse it too; they can stay on 0.5.0, the last release for them (see [Git installations](#git-installations)). See [Paseo's compatibility rules](https://paseo.sh/docs/plugins/reference#requirements).

Install the official `paseo` CLI and at least one of `claude`, `codex` or `cursor-agent` for the daemon's operating-system user. Applying an account reloads the agent with the CLI Paseo names in `PASEO_CLI`, which the desktop app sets to its bundled CLI, or, when that is unset or cannot start, with `paseo` from the daemon's PATH. Each provider CLI you want to use must be discoverable through the daemon's PATH or its configured Paseo provider command. A provider whose CLI is missing is not added to integration: Accounts says so and hides its **Current CLI** account. After installing it, reload the plugin, then select **Enable** in that provider's section if switching is already on for another provider.

Existing CLI subscription sign-ins appear as **Current CLI** accounts. After installation you can add isolated subscription accounts and optional official Anthropic or OpenAI API keys through Accounts. Alternate API providers, custom base URLs, and host-environment API key or authentication overrides are unsupported; the plugin refuses environment overrides rather than assuming which account they represent.

Cursor accounts need a Linux daemon. Add Cursor in Paseo's provider settings first, or configure `agents.providers.cursor` with `extends: "acp"`, `label: "Cursor"` and `command: ["cursor-agent", "acp"]`. The provider ID must be exactly `cursor` for Paseo's native Cursor adapter. Reload Account Switcher and enable its Cursor section. Managed accounts use browser sign-in.

Enable **Settings → Plugins → Enable plugins** on the target host. Paseo plugins are trusted, unsandboxed code. Installing this plugin and its dependencies grants them the daemon user's access, including files, processes, credentials, and network services.

## Plugin directory installations

On Paseo 0.11.0 or a later release, install the reviewed version listed on [paseo.sh](https://paseo.sh/plugins/dutchakdev/account-switcher):

```sh
paseo plugin add dutchakdev/account-switcher --host 127.0.0.1:6767
```

The directory pins an npm version once a reviewer approves it, so a release reaches the directory after it reaches npm. `paseo plugin update account-switcher` moves to the newest approved version.

## npm installations

Install the published package:

```sh
paseo plugin install npm:paseo-plugin-account-switcher --host 127.0.0.1:6767
```

Paseo installs the package and its one runtime dependency, `@iarna/toml`, without lifecycle scripts or development dependencies. The package's `npm-shrinkwrap.json` fixes that dependency's exact version, source and integrity, so every host installs the same tree. The package already contains the generated launcher, and its manifest has no preparation steps, so nothing is built on the daemon host. `paseo plugin update account-switcher` moves to the newest published version.

## Git installations

`paseo plugin install` also accepts a Git source; use one you trust. From Paseo 0.11.0, a bare `owner/name` names a plugin directory entry, so prefix the repository with `git:`, as in `git:dutchakdev/paseo-plugin-account-switcher`. Earlier versions, including the 0.11.0 betas, read `dutchakdev/paseo-plugin-account-switcher` as a GitHub repository; they can install only up to 0.5.0, with `--ref v0.5.0`. The manifest declares the required preparation steps:

```sh
npm ci --ignore-scripts --legacy-peer-deps
npm run build
```

Paseo runs these on the daemon host before activating a Git installation or update. A preparation failure leaves the installed version intact. On Paseo 0.9, a normal Git update follows the repository's default branch, even when the initial installation used a tag or commit. See the [Paseo CLI reference](https://paseo.sh/docs/plugins/reference#cli-reference) for source and revision syntax.

## Install a local checkout

Clone the repository onto the daemon machine. From that checkout:

```sh
npm ci --ignore-scripts --legacy-peer-deps
npm run check
paseo plugin install "$PWD" --host 127.0.0.1:6767
paseo plugin ls account-switcher --host 127.0.0.1:6767
```

`npm run check` builds the native-provider launcher, then typechecks and tests; the build must come first on a fresh checkout. Paseo compiles the plugin's client and server entries when loading it.

Require **running** in the plugin list, then open **Accounts** on that host. Select **Enable** in Accounts to activate switching. This is separate from the daemon-wide plugin switch: it saves the original provider commands and replaces them with account-aware launchers. It does not restart existing chats.

Keep one Account Switcher installation per daemon data directory. The registry and launchers use a fixed `account-switcher` directory; installing the same source under another runtime ID does not create an independent account store.

## Remote daemons

The source path passed to `plugin install` must exist **on the target daemon machine**. The command does not upload a local checkout. Prepare the source and run the dependency/build/check commands there, using the daemon's operating-system user.

Then install from that machine with a local host target, or select it through Paseo's supported SSH host syntax:

```sh
# Replace the user, host, and absolute path with those of the daemon machine.
paseo plugin install /absolute/path/on/daemon/account-switcher --host ssh://user@host
paseo plugin ls account-switcher --host ssh://user@host
```

Use the same `--host` value for subsequent management commands. If Accounts is available on several connected hosts, use its host picker to choose the intended daemon. Accounts, defaults, sign-ins, and limits belong to that host.

For remote sign-in, use **Device code** for Codex. Codex's **In browser** mode needs a browser on the daemon computer because its callback uses localhost. Claude's manual authorization-code flow and Cursor's browser sign-in can be completed from another device.

## Add an API key

Official Anthropic and OpenAI API keys can be added as reserve accounts alongside your subscriptions. Keys are checked against the official `/v1/models` endpoints only (`https://api.anthropic.com/v1/models` and `https://api.openai.com/v1/models`); custom base URLs and third-party endpoints are not supported.

1. Open **Accounts**, find the **Claude** or **Codex · ChatGPT** section, and select **Add API key**.
2. Enter a name (for example, `Backup`), paste your official API key (such as a key in `sk-test-FAKE…` form), and select **Add**. The plugin verifies the key before saving it; adding the same key twice for one provider is refused.
3. Optional: to use the key automatically as a reserve when every signed-in subscription is used up, turn on **Continue on an API key** under **When every subscription is used up**. This switch is off by default and is disabled while **Always use the default** is on. If you also want running chats to move onto the key without clicking, set **When a limit runs out during a chat** to **Switch automatically**.

Where keys are stored on the daemon:

- **Claude:** `<plugin data dir>/keys/<account id>` with mode `0600` inside a `0700` directory. The launcher injects the key only as `ANTHROPIC_API_KEY` when starting the CLI.
- **Codex:** passed over stdin to `codex login --with-api-key` and stored in that key profile's `auth.json` (its file mode is set by the Codex CLI), whose `config.toml` sets `forced_login_method = "api"`.

Keys stay on the daemon, never appear in limits, the usage monitor, or Paseo's Usage view, and cannot be set as the provider default. Key cards provide **Check**, **Replace key** (keeps bindings; running agents use the new key from their next start), **Rename**, and **Remove** (switch bound agents away first; deletes the saved key file and profile).

An agent moved onto a key through new-agent fallback, a failover row button, or automatic failover moves back to a subscription once a limits reading shows one has room—at the end of its turn or when the new reading arrives—without sending **Continue.** An agent you put on a key yourself (**Apply**, `/account`, or at creation) stays on the key. After a daemon restart, returns wait until Paseo next calls the plugin (an agent hook or an open Accounts or Usage view), so an idle key agent can spend one turn on the key before it returns. **Continue on an API key** needs a default account for the provider and is unavailable until one is chosen.

### Set a spend limit

API keys bill a card per token once any monthly credits are used up. Account Switcher cannot read your credit balance or money spent and does not enforce a spend cap, so the provider's own limit is the only guard. Set it before turning on **Continue on an API key** (or switching a chat to a key). The **Add API key** and **Replace key** forms include an **Open spend limits** link to the provider's page.

- **Claude.** In the [Claude Console](https://platform.claude.com/spending/spend-limits), open **Spend limits**, choose **Monthly spend limit**, then **Set limit** (or **Adjust limit**). When usage reaches it, the API rejects requests (HTTP 400, "You have reached your specified API usage limits"). Anthropic notes that a limit on the default workspace might not count or stop some usage; the organization limit applies to all usage.
- **OpenAI.** On the [OpenAI Platform limits page](https://platform.openai.com/settings/organization/limits), enter a monthly spend limit **and turn on Enforce a hard limit**. A limit alone does not make requests fail, and spend alerts never do. Limits exist per organization, per project, and per API key (set a hard limit on the key at [API keys](https://platform.openai.com/api-keys)).

Set the limit to the amount you are willing to spend (for example, your monthly credit allowance). Enforcement is not instantaneous, so recorded spend can slightly exceed the limit. When the limit stops a key, the chat shows the provider's own error; there is no automatic failover away from a key.

## Update

Finish or cancel active sign-ins first: reloading the plugin stops its background sign-in processes.

For a **local checkout**, update it, then run:

```sh
npm ci --ignore-scripts --legacy-peer-deps
npm run check
paseo plugin reload account-switcher --host 127.0.0.1:6767
paseo plugin ls account-switcher --host 127.0.0.1:6767
```

For a **plugin directory, npm, or Git installation**, run `paseo plugin update`. Paseo shows the new revision and asks for approval; a Git update also runs the manifest's preparation steps:

```sh
paseo plugin update account-switcher --host 127.0.0.1:6767
paseo plugin ls account-switcher --host 127.0.0.1:6767
```

Use your installation's host throughout. A daemon restart is unnecessary. A failed source reload needs a source fix and another reload; inspect the plugin status and logs instead of assuming the old bundle remains active.

Before setting up Cursor, back up the [account registry](architecture.md#stored-data). A downgrade to a version without Cursor support requires a registry from before Cursor was recorded. Restore the original commands by turning off **Account switching** in Accounts, disable the plugin, then restore that backup before loading the older version. This also restores settings and chat assignments from the backup; it does not delete separate credential files.

## Disable or remove

1. In **Accounts**, turn off **Account switching** to restore the original provider commands.
2. Disable the plugin on the same daemon:

   ```sh
   paseo plugin disable account-switcher --host 127.0.0.1:6767
   ```

3. If you also want to remove its installation, run:

   ```sh
   paseo plugin remove account-switcher --host 127.0.0.1:6767
   ```

Integration restoration preserves other provider settings. If no explicit command existed originally, it restores the discovered official CLI's absolute path. Provider commands changed by something else are not overwritten during restoration.

Disabling integration leaves running chats alone; their next reload uses the system CLI. The switcher can show **Account not confirmed** until a subsequent startup is confirmed.

Removal leaves a local checkout in place but deletes Paseo's managed copy of a plugin directory, npm, or Git installation. In every case, Account Switcher's separate data directory remains. To delete a managed profile and its credentials, remove the account in Accounts **before** removing the plugin. Shared provider history is retained. See [stored data](architecture.md#stored-data) for the paths and deletion boundary.

To resume after disabling, enable the plugin, confirm it is running, then turn on **Account switching** in Accounts:

```sh
paseo plugin enable account-switcher --host 127.0.0.1:6767
```

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Accounts is missing | Confirm the selected host, Paseo 0.11.0 or newer (including beta releases after 0.11.0) on the app and daemon, the global plugin switch, and `running` status. |
| Provider CLI not found | No supported CLI was found. Check the installations and the daemon user's PATH or configured provider commands. Cursor also needs an enabled `cursor` provider. A terminal shell's PATH can differ from a background daemon's. |
| A provider says its CLI was not found | That provider is skipped. The other providers keep working. Install its CLI or configure its command, reload the plugin, then select **Enable** in its section. |
| Authentication override error | Check provider settings, CLI arguments, and the daemon environment for API keys, custom endpoints, or alternate providers. Host-environment API keys and overrides are still refused; remove them and add an official API key through **Accounts → Add API key** instead. Do not paste secret values into a report. |
| API key unavailable or rejected | Open **Accounts** and select **Check** on the key card, or **Replace key** if the key was rotated, revoked, or its local key file is missing. Running agents use a replaced key from their next start. |
| Provider commands changed | Something else replaced a launcher. Review that configuration change, then explicitly select **Enable** again if you want Account Switcher to own provider launches. |
| Sign-in link does not open | In the desktop app, use **Copy link** and your usual browser. Elsewhere, use **Open browser** or **Copy link**. **Show sign-in link** provides selectable text when clipboard access fails. |
| Codex browser sign-in stalls remotely | Cancel and choose **Device code**, or finish **In browser** sign-in on the daemon computer. |
| Device sign-in is unavailable | Check the provider's device-code sign-in setting and CLI support, or use **In browser** sign-in on the daemon computer. |
| Sign-in status temporarily fails | The dialog retries status automatically. Use **Retry status** to retry immediately. If a stopped or interrupted attempt remains reserved, use **Cancel sign-in** before starting again. |
| Apply is disabled | Wait for the response and any permission request to finish; verify the selected account is signed in and has no active sign-in. |
| Apply says the native agent reload failed | `paseo plugin logs account-switcher` shows why it failed. On Paseo before 0.14 it also names the CLI that ran: check that this CLI runs for the daemon's user and reaches the daemon. |
| Limits stopped updating and Accounts says Check usage is off | The host's **Check usage** setting is off. The plugin makes no limit requests and offers no switch until it is on again. |
| Account not confirmed | Select the intended account and apply it again while idle. Check the native agent status if reload still fails. |
| Limits are stale or unavailable | Read the account error, freshness, and retry time. **Refresh** respects backoff; expired authentication needs sign-in. Unreported values are not inferred. |
| Remove or sign-in is blocked | Select the account’s visible **Remove** button to see the blockers. Clear its default and pending selections, and switch all bound agents away. Archived agents also retain bindings. An agent that failed to start holds its account for at least 10 minutes. |
| Cursor isolation could not be verified | After a Cursor CLI update, the plugin could not confirm that Cursor uses the account's own credentials, so it refused the launch, sign-in check, or sign-in. Update Account Switcher; until then use **Current CLI · Cursor**. |
| Claude says sign-in is unavailable | Read the credential-access error. An inaccessible macOS Keychain is different from signing out; restore access before using **Check sign-in**. See below for background daemons. |

For loading failures:

```sh
paseo plugin ls account-switcher --host 127.0.0.1:6767
paseo plugin logs account-switcher --host 127.0.0.1:6767
```

A new agent that fails before registering in Paseo leaves an unconfirmed account reservation. The plugin releases it on a later check, at least 10 minutes after the start, once no CLI of that launch still runs and Paseo answers that the agent is gone. It does not release a potentially occupied profile merely because time has passed. Bindings for normally deleted agents are removed only after checking the complete agent list and the agent itself; archived bindings remain for resume.

When reporting a problem, include versions, sanitized errors, and reproduction steps. Remove account identities, authorization links, one-time codes, tokens, and local paths you do not want to publish.

### Claude credentials and background macOS daemons

A locked or inaccessible Keychain can make `claude auth status --json` report
`loggedIn: false` even though its saved sign-in still exists. Recent CLIs may
leave subscription metadata with empty tokens in `.credentials.json`; that file
cannot replace the inaccessible Keychain entry. Accounts reports **sign-in
unavailable** in this case and refuses switching until the official CLI can
confirm the account again.

Unlock the login Keychain for the daemon's execution context. A daemon started
from SSH or another background session may not share the desktop's access.
In a terminal belonging to that Paseo daemon, run:

```sh
security unlock-keychain ~/Library/Keychains/login.keychain-db
```

Enter the Keychain password directly at the hidden terminal prompt. Do not put
it in command arguments, environment variables, scripts, or chat. If the command
reports an incorrect password, the Keychain remains locked; its password may
not match the current macOS login password. After a successful unlock, select
**Check sign-in**, then **Refresh**. Provider retry delays still apply.

If this session still cannot read Keychain, use an isolated account through
**Add account** and the official provider sign-in. To change how the daemon is
launched, first finish running agents and arrange a separate daemon restart;
reloading this plugin does not change the daemon's security context. Apple
explains the distinction in [Daemons and Agents (TN2083)](https://developer.apple.com/library/archive/technotes/tn2083/_index.html).
