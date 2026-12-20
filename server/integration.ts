import { access, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import type { PaseoApi } from "./paseo-api";
import type { Provider } from "../shared/contracts";
import type { AccountStore, Registry } from "./store";
import { atomicWrite } from "./files";
import { LAUNCHER_SOURCE } from "./launcher-artifact";
import { assertSubscriptionEnvironment } from "./profiles";
import { CURSOR_PRELOAD } from "./cursor-runtime";

const providers = ["claude", "codex", "cursor"] as const;
const COMMAND_DRIFT = "Provider commands changed outside the plugin. Enable integration again to apply accounts.";
export const NO_PROVIDER_CLI = "Provider CLI not found. Install Claude Code, Codex, or Cursor, or configure its command in Paseo.";
export const launcherPath = (root: string, provider: Provider): string => join(root, "bin", `${provider}-launcher`);
/** The launcher bundle that every provider's launcher runs. */
export const launcherScriptPath = (root: string): string => join(root, "bin", "launcher.js");

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * A provider's launcher: a shell script that runs the bundle with the Node that runs this plugin, and names the
 * provider. The bundle used to be the launcher itself, behind `#!/usr/bin/env node`, which takes the first `node` on the
 * agent's PATH; a project that pins an old Node through mise, asdf or nvm put that one first, and it could not parse the
 * bundle (#58). Under the desktop app the plugin's Node is Paseo's Electron, which acts as Node only with
 * ELECTRON_RUN_AS_NODE; the launcher drops the variable again before it starts the provider CLI.
 */
export function launcherWrapper(node: string, script: string, provider: Provider, electron: boolean): string {
  const lines = ["#!/bin/sh", `# Account Switcher ${provider} launcher, written by the plugin at every start. Do not edit.`];
  if (electron) lines.push("ELECTRON_RUN_AS_NODE=1; ACCOUNT_SWITCHER_ELECTRON=1; export ELECTRON_RUN_AS_NODE ACCOUNT_SWITCHER_ELECTRON");
  lines.push(`exec ${shellQuote(node)} ${shellQuote(script)} ${provider} "$@"`);
  return `${lines.join("\n")}\n`;
}

export async function writeLaunchers(store: AccountStore): Promise<void> {
  const script = launcherScriptPath(store.root);
  await atomicWrite(script, LAUNCHER_SOURCE, 0o600);
  const electron = typeof process.versions.electron === "string";
  for (const provider of providers) await atomicWrite(launcherPath(store.root, provider), launcherWrapper(process.execPath, script, provider, electron), 0o700);
  await atomicWrite(join(store.root, "bin", "cursor-preload.cjs"), CURSOR_PRELOAD);
}

function commandArray(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || !value.length || !value.every(part => typeof part === "string") || !value[0]) throw new Error("The CLI command must be a nonempty array of arguments.");
  return [...value];
}
function owned(command: string[] | null, wrapper: string): boolean { return command?.length === 1 && command[0] === wrapper; }
function sameProviders(left: readonly Provider[], right: readonly Provider[]): boolean { return left.length === right.length && left.every(provider => right.includes(provider)); }
// A Cursor launcher left in Paseo's configuration while Cursor is out of the integration is not drift: Cursor stays off until enabled.
function sameOwnership(ownership: readonly Provider[], integrated: readonly Provider[]): boolean {
  return sameProviders(ownership.filter(provider => provider !== "cursor" || integrated.includes("cursor")), integrated);
}
/** Resolves a provider command to an executable path, or null when no executable exists. */
async function resolveCommand(command: string[], wrappers: string[]): Promise<string[] | null> {
  if (command.some(part => wrappers.includes(part))) throw new Error("A recursive launcher command was detected. Restore the original CLI.");
  const candidates = isAbsolute(command[0]) || command[0].includes("/") ? [resolve(command[0])] : (process.env.PATH ?? "").split(delimiter).filter(Boolean).map(path => join(path, command[0]));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      const resolved = await realpath(candidate);
      if (wrappers.includes(candidate) || wrappers.includes(resolved)) throw new Error("recursion");
      return [candidate, ...command.slice(1)];
    } catch (error) { if ((error as Error).message === "recursion") throw new Error("A recursive launcher command was detected. Restore the original CLI."); }
  }
  return null;
}

export async function prepareRuntime(paseo: PaseoApi, store: AccountStore): Promise<void> {
  await discoverCommands(paseo, store);
}

function invalidateLaunch(binding: Registry["bindings"][number], error: string): void {
  const awaitingReceipt = binding.launchToken !== null && binding.currentAccountId === null;
  binding.launchToken = null;
  if (binding.status === "switching" || (awaitingReceipt && binding.status !== "error")) {
    binding.currentAccountId = null; binding.status = "error"; binding.error = error;
  }
}

function disableIntegration(state: Registry, error: string): void {
  state.integration = { ...state.integration, enabled: false, error };
  for (const binding of state.bindings) invalidateLaunch(binding, error);
}

// Removing the optional Cursor provider, or a Cursor configuration that breaks isolation, leaves the other integrations active.
function dropCursor(state: Registry, entries: Record<string, unknown>, rejected: string | null): void {
  if ((entries.cursor && !rejected) || !state.integration.providers.includes("cursor")) return;
  state.integration.providers = state.integration.providers.filter(provider => provider !== "cursor");
  if (rejected && state.integration.enabled) state.integration.error = rejected;
  for (const binding of state.bindings) if (binding.provider === "cursor") invalidateLaunch(binding, rejected ?? COMMAND_DRIFT);
}

async function readProviderConfig(paseo: PaseoApi) {
  try { return (await paseo.config.get()).config; }
  catch { throw new Error("Could not read Paseo provider configuration. Retry once the host is ready."); }
}

const cursorOff = (reason: string): string => `Cursor account switching is off. ${reason} Then select Enable.`;

/** Why Cursor's configuration would break account isolation, or null. It keeps only Cursor out of the integration. */
function cursorRejection(config: Awaited<ReturnType<typeof readProviderConfig>>): string | null {
  const environment = config.providers.cursor?.env;
  const configured = environment && typeof environment === "object" ? environment as Record<string, unknown> : {};
  try {
    assertSubscriptionEnvironment("cursor", process.env);
    assertSubscriptionEnvironment("cursor", configured);
    for (const key of ["XDG_CONFIG_HOME", "CURSOR_CONFIG_DIR"]) {
      const value = configured[key] ?? process.env[key];
      if (typeof value === "string" && value && !isAbsolute(value)) throw new Error("Cursor's XDG_CONFIG_HOME and CURSOR_CONFIG_DIR must be absolute paths.");
    }
    return null;
  } catch (error) { return cursorOff((error as Error).message); }
}

export async function reconcileIntegration(paseo: PaseoApi, store: AccountStore): Promise<void> {
  const registry = await store.read();
  const config = await readProviderConfig(paseo);
  const rejected = registry.available.cursor ? cursorRejection(config) : null;
  let ownership: Provider[];
  try {
    for (const provider of providers) {
      // A provider without a CLI never launches, so its settings cannot affect the others. Cursor is checked on its own.
      if (!registry.available[provider] || provider === "cursor") continue;
      assertSubscriptionEnvironment(provider, process.env);
      const environment = config.providers[provider]?.env;
      assertSubscriptionEnvironment(provider, environment && typeof environment === "object" ? environment as Record<string, unknown> : {});
    }
    ownership = providers.filter(provider => owned(commandArray(config.providers[provider]?.command), launcherPath(store.root, provider)));
  } catch {
    const message = "Could not verify Paseo provider commands. Check the configuration and authentication overrides, then enable integration again.";
    await store.change(state => { disableIntegration(state, message); });
    throw new Error(message);
  }
  // Restoring the wrapper paths alone cannot authorize old launch receipts.
  // Only explicit installIntegration enables a disabled registry again.
  if (!(rejected && registry.integration.providers.includes("cursor")) && ownership.length && sameOwnership(ownership, registry.integration.providers)) return;
  await store.change(state => {
    dropCursor(state, config.providers, rejected);
    if (ownership.length && sameOwnership(ownership, state.integration.providers)) return;
    if (state.integration.enabled || ownership.length || state.bindings.some(binding => binding.launchToken !== null)) disableIntegration(state, COMMAND_DRIFT);
  });
}

async function discoverCommands(paseo: PaseoApi, store: AccountStore) {
  const config = await readProviderConfig(paseo);
  try { return await discoverRuntime(config, store); }
  catch (error) {
    await store.change(state => { disableIntegration(state, "Could not verify provider commands or authentication. Check the integration settings."); });
    throw error;
  }
}

async function discoverRuntime(config: Awaited<ReturnType<typeof readProviderConfig>>, store: AccountStore) {
  const registry = await store.read();
  // The shared bundle counts as a launcher too: `node bin/launcher.js codex` saved as the original command would recurse.
  const wrappers = [...providers.map(provider => launcherPath(store.root, provider)), launcherScriptPath(store.root)];
  const commands = { ...registry.commands }, originals = { ...registry.originalCommands }, sourceHomes = { ...registry.sourceHomes };
  const sourceEnvironment: typeof registry.sourceEnvironment = { claude: {}, codex: {}, cursor: {} };
  const available = { claude: false, codex: false, cursor: false };
  const ownership: Provider[] = [];
  const cursorConfigured = process.platform === "linux" && !!config.providers.cursor && config.providers.cursor.enabled !== false;
  let rejected: string | null = null;
  for (const provider of providers) {
    try {
      const current = commandArray(config.providers[provider]?.command);
      // A disabled or removed Cursor is skipped, except for an entry that still runs through the launcher.
      if (provider === "cursor" && !cursorConfigured && !owned(current, launcherPath(store.root, provider))) continue;
      if (provider === "cursor") rejected = cursorRejection(config);
      if (owned(current, launcherPath(store.root, provider))) {
        ownership.push(provider);
        if (!commands[provider]) throw new Error("The launcher is active without the original CLI command; restore the configuration manually.");
        // Keep the recorded command when its CLI is gone: restoration still needs it.
        const resolved = await resolveCommand(commands[provider]!, wrappers);
        if (resolved) commands[provider] = resolved;
        available[provider] = resolved !== null;
      } else {
        originals[provider] = current;
        commands[provider] = await resolveCommand(current ?? (provider === "cursor" ? ["cursor-agent", "acp"] : [provider]), wrappers);
        available[provider] = commands[provider] !== null;
      }
    } catch (error) {
      // A Cursor command that cannot run is rejected like its configuration: only Cursor leaves the integration.
      if (provider !== "cursor") throw error;
      rejected = cursorOff((error as Error).message);
    }
    // A rejected Cursor keeps its last settings and stays out of the integration.
    if (!available[provider] || provider === "cursor" && rejected) { Object.assign(sourceEnvironment[provider], registry.sourceEnvironment[provider]); continue; }
    const environment = config.providers[provider]?.env;
    const configured = environment && typeof environment === "object" ? environment as Record<string, unknown> : {};
    assertSubscriptionEnvironment(provider, process.env);
    assertSubscriptionEnvironment(provider, configured);
    const keys = provider === "claude" ? ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"] as const : provider === "cursor" ? ["XDG_CONFIG_HOME", "CURSOR_CONFIG_DIR"] as const : ["CODEX_HOME"] as const;
    for (const key of keys) {
      const value = configured[key] ?? process.env[key];
      // An explicitly empty override selects the default credential namespace.
      if(key==="CLAUDE_SECURESTORAGE_CONFIG_DIR"&&value===""){
        sourceEnvironment.claude.CLAUDE_SECURESTORAGE_CONFIG_DIR="";
        continue;
      }
      if (typeof value === "string" && value) {
        if (!isAbsolute(value)) throw new Error("The provider profile path must be absolute.");
        (sourceEnvironment[provider] as Record<string, string>)[key] = value;
      }
    }
    // Pin one shared session/settings home for probes, logins and every account launch.
    if (provider === "cursor") sourceEnvironment.cursor.CURSOR_CONFIG_DIR ||= join(homedir(),".cursor");
    if (provider === "cursor") {
      const store = configured.AGENT_CLI_CREDENTIAL_STORE ?? process.env.AGENT_CLI_CREDENTIAL_STORE;
      if (typeof store === "string") sourceEnvironment.cursor.AGENT_CLI_CREDENTIAL_STORE = store;
    }
    const value = provider === "claude" ? sourceEnvironment.claude.CLAUDE_CONFIG_DIR : provider === "cursor" ? sourceEnvironment.cursor.XDG_CONFIG_HOME : sourceEnvironment.codex.CODEX_HOME;
    sourceHomes[provider] = typeof value === "string" && isAbsolute(value) ? resolve(value) : join(homedir(), provider === "claude" ? ".claude" : provider === "cursor" ? ".config" : ".codex");
  }
  if (!available.claude && !available.codex && !available.cursor) throw new Error(NO_PROVIDER_CLI);
  await writeLaunchers(store);
  // The wrapper must see its originals before the daemon can run provider discovery.
  await store.change(state => {
    state.commands = commands; state.originalCommands = originals; state.sourceHomes = sourceHomes; state.sourceEnvironment = sourceEnvironment; state.available = available;
    // Cursor's own login is listed once Cursor is set up; accounts stay manageable if it is removed later.
    if (cursorConfigured && !state.accounts.some(account => account.id === "system-cursor")) state.accounts.push({ id: "system-cursor", provider: "cursor", kind: "subscription", models: null, label: "Current CLI · Cursor", source: "system", home: sourceHomes.cursor, email: null, plan: null, authStatus: "unknown", createdAt: new Date().toISOString(), identityKey: null, generation: 0, loginToken: null });
    dropCursor(state, config.providers, rejected);
    if (!sameOwnership(ownership, state.integration.providers) && (ownership.length || state.integration.enabled || state.bindings.some(binding => binding.launchToken !== null))) disableIntegration(state, COMMAND_DRIFT);
    for (const account of state.accounts) if (account.source === "system") account.home = sourceHomes[account.provider];
  });
  return { config, rejected, available, ownership };
}

export async function installIntegration(
  paseo: PaseoApi, store: AccountStore, prepare?: (integrated: readonly Provider[]) => Promise<void>,
): Promise<void> {
  const { config, rejected, available, ownership } = await discoverCommands(paseo, store);
  // A provider without a CLI keeps its Paseo command. One whose launcher is already installed stays owned. A rejected Cursor stays out.
  const integrated = providers.filter(provider => !(provider === "cursor" && rejected) && (available[provider] || ownership.includes(provider)));
  if (!integrated.length && rejected) throw new Error(rejected);
  await prepare?.(integrated);
  try {
    await paseo.config.patch({ providers: Object.fromEntries(integrated.map(provider => [provider, { ...config.providers[provider], command: [launcherPath(store.root, provider)] }])) });
  } catch {
    // Paseo can apply a patch and start using the launchers before its response reaches us.
    const current = await paseo.config.get().then(result => result.config, () => undefined);
    const ownership = current && providers.filter(provider => owned(commandArray(current.providers[provider]?.command), launcherPath(store.root, provider)));
    if (!ownership || !sameOwnership(ownership, integrated)) {
      throw new Error("Could not confirm Paseo provider integration. Check the configuration and try again.");
    }
  }
  await store.change(state => { state.integration = { enabled: true, error: rejected, providers: integrated }; });
}

export async function restoreIntegration(paseo: PaseoApi, store: AccountStore): Promise<void> {
  const { config } = await paseo.config.get(), registry = await store.read();
  const patch: Record<string, Record<string, unknown>> = {};
  for (const provider of providers) {
    if (!owned(commandArray(config.providers[provider]?.command), launcherPath(store.root, provider))) continue;
    const command = registry.originalCommands[provider] ?? registry.commands[provider];
    if (!command?.length) throw new Error("The original CLI command is missing; automatic restoration is unavailable.");
    patch[provider] = { ...config.providers[provider], command };
  }
  try {
    if (Object.keys(patch).length) await paseo.config.patch({ providers: patch });
    await store.change(state => { state.integration = { ...state.integration, enabled: false, error: null }; });
  } catch { throw new Error("Paseo did not restore the original provider commands. Try again."); }
}
