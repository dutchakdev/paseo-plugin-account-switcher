import { profileHome, validProfile } from "./profile-home";
import { spawn } from "node:child_process";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { readRegistry } from "./store";
import { assertManagedCommand, buildAccountEnv, prepareProfile } from "./profiles";
import { readKeyFile } from "./api-keys";
import { atomicWrite } from "./files";
import { cursorMarker, verifyCursorCommand, waitCursorMarker } from "./cursor-runtime";

class LauncherError extends Error {}
let loginCompletion: { path: string; loginToken: string } | undefined;
async function finishLogin(exitCode: number): Promise<void> {
  if (loginCompletion) await atomicWrite(loginCompletion.path, JSON.stringify({ loginToken: loginCompletion.loginToken, exitCode, finishedAt: new Date().toISOString() }));
}

async function main(): Promise<void> {
  // bin/<provider>-launcher, a shell script, runs this bundle (bin/launcher.js) and names the provider first.
  const executable = resolve(process.argv[1]), root = dirname(dirname(executable)), named = process.argv[2];
  const provider = basename(executable) === "launcher.js" && (named === "claude" || named === "codex" || named === "cursor") ? named : null;
  if (!provider) throw new LauncherError("Unknown account launcher.");
  let registry;
  try { registry = await readRegistry(root); } catch { throw new LauncherError("Account registry is missing or corrupt; launch refused."); }
  const command = registry.commands[provider];
  const launchers = [join(root, "bin", "claude-launcher"), join(root, "bin", "codex-launcher"), join(root, "bin", "cursor-launcher"), join(root, "bin", "launcher.js")];
  if (!command?.[0] || !isAbsolute(command[0]) || command.some(part => isAbsolute(part) && launchers.includes(resolve(part)))) throw new LauncherError("Original provider command is unavailable; launch refused.");
  let args = process.argv.slice(3), env = { ...process.env };
  // Set by the wrapper only to run Paseo's Electron as Node; the provider CLI must not inherit it.
  if (env.ACCOUNT_SWITCHER_ELECTRON) { delete env.ELECTRON_RUN_AS_NODE; delete env.ACCOUNT_SWITCHER_ELECTRON; }
  const login = args[0] === "--account-switcher-login", agentId = env.PASEO_AGENT_ID;
  const binding = agentId ? registry.bindings.find(candidate => candidate.agentId === agentId && candidate.provider === provider) : undefined;
  const accountId = login ? args[1] : binding?.launchAccountId ?? binding?.currentAccountId;
  if (login && (!accountId || (args.length !== 2 && !(provider === "codex" && args.length === 3 && args[2] === "--browser")))) throw new LauncherError("Invalid account login arguments.");
  const account = accountId ? registry.accounts.find(candidate => candidate.id === accountId && candidate.provider === provider) : undefined;
  if (accountId && !account) throw new LauncherError("Assigned account profile is unavailable; launch refused.");
  if (login && (account?.source !== "managed" || account?.kind === "apiKey")) throw new LauncherError("Only managed account profiles support this login command.");
  if (!login && account?.loginToken) throw new LauncherError("Account login is still in progress; launch refused.");
  if (account?.source === "managed") {
    if (!/^[a-zA-Z0-9_-]+$/.test(account.id) || resolve(account.home) !== profileHome(root, account)) throw new LauncherError("Assigned account profile path is invalid; launch refused.");
    if (login) {
      if (!account.loginToken || account.stagedRevision) throw new LauncherError("Start this account login from Paseo before running the login launcher.");
      loginCompletion = { path: join(root, "logins", `${account.id}.json`), loginToken: account.loginToken };
    }
    try { await assertManagedCommand(provider, [...command.slice(1), ...args]); }
    catch { throw new LauncherError("Provider arguments override account isolation; launch refused."); }
    try {
      if (!await validProfile(root, account)) throw new Error();
    } catch { throw new LauncherError("Assigned account profile is missing or redirected; launch refused. Restore the profile or select another account."); }
    try { await prepareProfile({ provider, home: account.home, sourceHome: registry.sourceHomes[provider], sourceEnvironment: registry.sourceEnvironment[provider], kind: account.kind }); } catch { throw new LauncherError("Account profile preparation failed; inspect shared provider configuration."); }
    // The plugin can release a new agent's binding while this waited, and then nothing keeps the profile from being removed or signed in again.
    if (!login) {
      let current;
      try { current = await readRegistry(root); } catch { throw new LauncherError("Account registry is missing or corrupt; launch refused."); }
      if (!current.bindings.some(candidate => candidate.agentId === agentId)) throw new LauncherError("The account reservation was released while this agent started; launch refused.");
    }
  }
  if (provider === "cursor") {
    Object.assign(env,registry.sourceEnvironment.cursor);
    delete env.CURSOR_API_KEY; delete env.CURSOR_AUTH_TOKEN;
    if (env.PASEO_CURSOR_ORIGINAL_ENV) {
      const original = JSON.parse(env.PASEO_CURSOR_ORIGINAL_ENV) as Record<string, string | undefined>;
      for (const key of ["XDG_CONFIG_HOME","AGENT_CLI_CREDENTIAL_STORE"] as const) {
        const value = original[key] ?? registry.sourceEnvironment.cursor[key];
        if (value === undefined) delete env[key]; else env[key] = value;
      }
    }
    delete env.PASEO_CURSOR_ORIGINAL_ENV;
  }
  if (account?.source === "managed") {
    // Paseo clears the parent session's variables; a session-open plugin can then contribute an explicit
    // entrypoint label (getpaseo/paseo#8164). Carry it over so the CLI does not fall back to sdk-cli.
    const entrypoint = provider === "claude" && !login ? env.CLAUDE_CODE_ENTRYPOINT : undefined;
    env = buildAccountEnv(provider, account.home, env);
    if (entrypoint) env.CLAUDE_CODE_ENTRYPOINT = entrypoint;
    if (provider === "claude" && account.kind === "apiKey") {
      let key: string | null;
      try { key = await readKeyFile(root, account.id); } catch { key = null; }
      if (!key) throw new LauncherError("The API key is unavailable; replace the key in Accounts.");
      env.ANTHROPIC_API_KEY = key;
    }
  }
  if (login) args = provider === "cursor" ? ["login"] : provider === "claude" ? ["auth", "login", "--claudeai"] : args[2] === "--browser" ? ["login"] : ["login", "--device-auth"];
  const prefix = login && provider === "cursor" && command.at(-1) === "acp" ? command.slice(1,-1) : command.slice(1);
  const cursorAcp = provider === "cursor" && !login;
  let marker: Awaited<ReturnType<typeof cursorMarker>> | undefined;
  if (provider === "cursor" && account?.source === "managed") {
    try { await verifyCursorCommand(command.at(-1) === "acp" ? command.slice(0,-1) : command, env); }
    catch { throw new LauncherError("Cursor credential isolation could not be verified; launch refused."); }
    marker = await cursorMarker(); env.PASEO_CURSOR_PRELOAD_MARKER = marker.path;
  }
  const child = spawn(command[0], [...prefix, ...args], { env, stdio: cursorAcp && marker ? ["pipe", "inherit", "inherit"] : "inherit" });
  child.stdin?.on("error", () => {});
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const forward = new Map<NodeJS.Signals, () => void>();
  for (const signal of signals) { const handler = () => { child.kill(signal); }; forward.set(signal, handler); process.on(signal, handler); }
  let receipt: Promise<void> = Promise.resolve();
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit, reject) => {
    child.once("error", () => reject(new LauncherError("Could not start the configured provider CLI.")));
    child.once("spawn", () => {
      if (marker || !login && binding && account && agentId) {
        receipt = (async () => {
          if (marker) {
            await waitCursorMarker(marker.path, child.pid!);
            if (cursorAcp) process.stdin.pipe(child.stdin!);
          }
          if (!login && binding && account && agentId) await atomicWrite(join(root, "receipts", `${encodeURIComponent(agentId)}.json`), JSON.stringify({ accountId: account.id, launchToken: binding.launchToken, pid: child.pid, at: new Date().toISOString() }));
        })();
        // A receipt failure cannot be treated as a successful identity switch.
        receipt.catch(() => { child.kill("SIGTERM"); });
      }
    });
    child.once("close", (code, signal) => resolveExit({ code, signal }));
  });
  let result: Awaited<typeof exited>;
  try { result = await exited; await receipt; }
  finally { await marker?.cleanup(); }
  await finishLogin(result.code ?? 1);
  for (const [signal, handler] of forward) process.removeListener(signal, handler);
  if (login && provider === "codex" && result.code !== 0) {
    const wrapper = join(root, "bin", "codex-launcher"), quoted = `'${wrapper.replace(/'/g, `'\\''`)}'`;
    process.stderr.write(`\nDevice login can require enabling device-code authentication in ChatGPT security settings. For browser login on this host, run:\n${quoted} --account-switcher-login ${account!.id} --browser\n`);
  }
  if (result.signal) { process.kill(process.pid, result.signal); return; }
  process.exitCode = result.code ?? 1;
}

main().catch(async error => {
  await finishLogin(1).catch(() => {});
  const safe = error instanceof LauncherError ? error.message : "Account launcher failed.";
  // Only errors constructed above leave this process. Filesystem/parse failures remain private.
  process.stderr.write(`Account switcher: ${safe}\n`);
  process.exitCode = 1;
});
