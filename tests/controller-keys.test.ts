import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";

const mocks = vi.hoisted(() => ({
  launchLogin: vi.fn(),
  probeAccount: vi.fn(),
  removeAccountCredentials: vi.fn(),
  prepareRuntime: vi.fn(),
  reconcileIntegration: vi.fn(),
  renewExpiredClaudeToken: vi.fn(),
  usage: {
    checksEnabled: vi.fn(async () => true),
    start: vi.fn(),
    close: vi.fn(),
    invalidate: vi.fn(),
    refresh: vi.fn(),
    list: vi.fn(),
  },
}));

vi.mock("../server/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/auth")>();
  return {
    ...actual,
    launchLogin: mocks.launchLogin,
    probeAccount: mocks.probeAccount,
    removeAccountCredentials: mocks.removeAccountCredentials,
  };
});
vi.mock("../server/integration", () => ({
  writeLaunchers: async () => {},
  prepareRuntime: mocks.prepareRuntime,
  reconcileIntegration: mocks.reconcileIntegration,
  installIntegration: async () => {},
  restoreIntegration: async () => {},
}));
vi.mock("../server/usage", () => ({
  createUsageService: () => mocks.usage,
  readCredentialVersion: async () => "fixture-version",
  usageChecksEnabled: async () => true,
}));
vi.mock("../server/usage/claude", () => ({
  renewExpiredClaudeToken: mocks.renewExpiredClaudeToken,
}));

import { AccountController } from "../server/controller";
import { AccountStore, accountFrom } from "../server/store";
import { keyIdentity, readKeyFile, removeKeyFile, type KeyCheck } from "../server/api-keys";
import { discoverAccounts } from "../server/paseo-usage";
import * as rpc from "../shared/contracts";
import contribute from "../index.server";

const KEY = "sk-test-FAKE0000000000001234";
const KEY2 = "sk-test-FAKE9999999999995678";
const KEY3 = "sk-test-FAKE5555555555559012";

const roots: string[] = [];
const controllers: AccountController[] = [];
const paseo = {
  agents: {
    ref: () => ({
      refresh: async () => ({
        agent: { provider: "claude", status: "idle", activeTurn: null, pendingPermissions: [], archivedAt: null },
      }),
    }),
  },
} as unknown as PaseoApi;

let check: ReturnType<typeof vi.fn<(provider: "claude" | "codex", key: string) => Promise<KeyCheck>>>;
let writeCodexKey: ReturnType<typeof vi.fn<(command: string[], env: NodeJS.ProcessEnv, key: string) => Promise<void>>>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.launchLogin.mockReset().mockResolvedValue({ workspaceId: "login-workspace", terminalId: "login-terminal" });
  mocks.probeAccount.mockReset().mockResolvedValue({ identityKey: "fixture-account", email: "a@example.test", plan: "plus", authStatus: "ready" });
  mocks.removeAccountCredentials.mockReset().mockResolvedValue(undefined);
  mocks.prepareRuntime.mockReset().mockResolvedValue(undefined);
  mocks.reconcileIntegration.mockReset().mockResolvedValue(undefined);
  mocks.renewExpiredClaudeToken.mockReset().mockResolvedValue(false);
  mocks.usage.close.mockResolvedValue(undefined);
  mocks.usage.refresh.mockResolvedValue([]);
  mocks.usage.list.mockResolvedValue([]);
  check = vi.fn(async () => ({ status: "ready", models: ["m-1"] }));
  writeCodexKey = vi.fn(async () => {});
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(controllers.splice(0).map(controller => controller.close()));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function start() {
  const dir = await mkdtemp(join(tmpdir(), "account-controller-keys-"));
  roots.push(dir);
  const root = join(dir, "account-switcher");
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(dir, "source-claude"));
  vi.stubEnv("CODEX_HOME", join(dir, "source-codex"));
  const controller = new AccountController(root, {}, { check, writeCodexKey });
  controllers.push(controller);
  await controller.ready;
  await controller.store.change(r => {
    r.available = { claude: true, codex: true, cursor: false };
    r.commands = { claude: ["fixture-claude"], codex: ["fixture-codex"], cursor: null };
  });
  return { controller, root, dir };
}

function expectNoKeyPart(text: string, key: string) {
  expect(text).not.toContain(key);
  expect(text).not.toContain(key.slice(0, 12));
  expect(text).not.toContain(key.slice(-8));
  expect(text).not.toContain(key.slice(-4));
}

async function expectError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error("Expected promise to reject");
}

describe("AccountController API key lifecycle", () => {
  it("adds a Claude key after the provider accepts it, and never returns the key", async () => {
    const { controller, root } = await start();
    const account = await controller.addKey("claude", "Backup", KEY);
    expect(account).toMatchObject({
      kind: "apiKey",
      plan: "API key",
      email: null,
      keyHint: "…" + KEY.slice(-4),
      authStatus: "ready",
    });
    expect(JSON.stringify(account)).not.toContain(KEY);
    expect(account).not.toHaveProperty("models");
    expect(account).not.toHaveProperty("identityKey");
    expect(account).not.toHaveProperty("home");
    expect(await readKeyFile(root, account.id)).toBe(KEY);
    expect(JSON.stringify(await controller.store.snapshot())).not.toContain(KEY);
    const stored = accountFrom(await controller.store.read(), account.id);
    expect(stored).toMatchObject({
      identityKey: keyIdentity(KEY),
      keyHint: "…" + KEY.slice(-4),
      models: ["m-1"],
      plan: "API key",
      email: null,
      authStatus: "ready",
    });
  });

  it("adds a Codex key with an API-key profile and passes the Codex command and CODEX_HOME", async () => {
    const { controller } = await start();
    const account = await controller.addKey("codex", "Codex Backup", KEY);
    expect(account).toMatchObject({
      provider: "codex",
      kind: "apiKey",
      plan: "API key",
      email: null,
      keyHint: "…" + KEY.slice(-4),
      authStatus: "ready",
    });
    const stored = accountFrom(await controller.store.read(), account.id);
    expect(writeCodexKey).toHaveBeenCalledOnce();
    expect(writeCodexKey.mock.calls[0][0]).toEqual(["fixture-codex"]);
    expect(writeCodexKey.mock.calls[0][1].CODEX_HOME).toBe(stored.home);
    expect(writeCodexKey.mock.calls[0][2]).toBe(KEY);
    const config = await readFile(join(stored.home, "config.toml"), "utf8");
    expect(config).toContain('forced_login_method = "api"');
  });

  it("refuses an unavailable provider CLI before verifying or creating anything", async () => {
    const { controller } = await start();
    await controller.store.change(r => { r.available.claude = false; });
    await expect(controller.addKey("claude", "Backup", KEY)).rejects.toThrow("Claude Code CLI was not found");
    expect(check).not.toHaveBeenCalled();
    expect((await controller.store.read()).accounts.filter(a => a.kind === "apiKey")).toHaveLength(0);
  });

  it("refuses a rejected or unverifiable key before creating anything, without echoing the key", async () => {
    const { controller } = await start();
    check.mockResolvedValueOnce({ status: "rejected" });
    const rejectedError = await expectError(controller.addKey("claude", "B", KEY));
    expect(rejectedError.message).toBe("The key was rejected.");
    expectNoKeyPart(rejectedError.message, KEY);

    check.mockResolvedValueOnce({ status: "unverified" });
    const unverifiedError = await expectError(controller.addKey("claude", "B", KEY));
    expect(unverifiedError.message).toBe("Could not verify the key; try again.");
    expectNoKeyPart(unverifiedError.message, KEY);

    expect((await controller.store.read()).accounts.filter(a => a.kind === "apiKey")).toHaveLength(0);
  });

  it("refuses the same key twice on the same provider (trimmed), and allows it on the other provider", async () => {
    const { controller } = await start();
    await controller.addKey("codex", "First", KEY);
    const dupError = await expectError(controller.addKey("codex", "Second", `  ${KEY}  `));
    expect(dupError.message).toBe("This key is already added as First.");
    expectNoKeyPart(dupError.message, KEY);

    // Same key on the other provider is allowed (providers have distinct key spaces).
    await expect(controller.addKey("claude", "Other provider", KEY)).resolves.toMatchObject({ provider: "claude", kind: "apiKey" });
  });

  it("stores an empty model list as [] on ready checks and leaves models untouched on failed checks", async () => {
    const { controller } = await start();
    check.mockResolvedValueOnce({ status: "ready", models: [] });
    const key = await controller.addKey("claude", "Backup", KEY);
    expect(accountFrom(await controller.store.read(), key.id).models).toEqual([]);

    check.mockResolvedValueOnce({ status: "ready", models: [] });
    await controller.replaceKey(key.id, KEY2);
    expect(accountFrom(await controller.store.read(), key.id).models).toEqual([]);

    check.mockResolvedValueOnce({ status: "ready", models: ["m-1"] });
    expect((await controller.checkAccount(key.id)).models).toEqual(["m-1"]);
    check.mockResolvedValueOnce({ status: "ready", models: [] });
    expect((await controller.checkAccount(key.id)).models).toEqual([]);
    check.mockResolvedValueOnce({ status: "unverified" });
    expect((await controller.checkAccount(key.id)).models).toEqual([]);
  });

  it("leaves nothing behind when storing the key fails", async () => {
    const { controller, root } = await start();
    writeCodexKey.mockRejectedValueOnce(new Error("Codex could not save the key."));
    await expect(controller.addKey("codex", "B", KEY)).rejects.toThrow("Codex could not save the key.");
    const state = await controller.store.read();
    expect(state.accounts.some(a => a.kind === "apiKey")).toBe(false);
    expect(await readdir(join(root, "accounts")).catch(() => [])).toEqual([]);
  });

  it("replaces a key in place: new identity, next generation, same bindings", async () => {
    const { controller, root } = await start();
    const key = await controller.addKey("claude", "Backup", KEY);
    await controller.store.prepare("agent-1", "claude", key.id);
    await controller.store.change(r => {
      const b = r.bindings.find(item => item.agentId === "agent-1")!;
      b.currentAccountId = key.id;
      b.launchAccountId = key.id;
      b.pendingAccountId = null;
    });
    const before = accountFrom(await controller.store.read(), key.id);
    check.mockResolvedValueOnce({ status: "ready", models: ["m-new"] });
    const replaced = await controller.replaceKey(key.id, KEY2);
    expect(replaced).toMatchObject({ id: key.id, keyHint: "…" + KEY2.slice(-4), authStatus: "ready" });
    expect(JSON.stringify(replaced)).not.toContain(KEY2);

    const after = accountFrom(await controller.store.read(), key.id);
    expect(after.identityKey).toBe(keyIdentity(KEY2));
    expect(after.generation).toBe(before.generation + 1);
    expect(after.keyHint).toBe("…" + KEY2.slice(-4));
    expect(after.models).toEqual(["m-new"]);
    expect(await readKeyFile(root, key.id)).toBe(KEY2);
    expect((await controller.store.read()).bindings.find(b => b.agentId === "agent-1")?.currentAccountId).toBe(key.id);

    await expect(controller.replaceKey("system-claude", KEY2)).rejects.toThrow("Only an API key can be replaced.");
  });

  it("replaces a Codex key in place via writeCodexKey", async () => {
    const { controller } = await start();
    const key = await controller.addKey("codex", "Codex Backup", KEY);
    const before = accountFrom(await controller.store.read(), key.id);
    writeCodexKey.mockClear();

    await controller.replaceKey(key.id, KEY2);
    expect(writeCodexKey).toHaveBeenCalledOnce();
    expect(writeCodexKey.mock.calls[0][0]).toEqual(["fixture-codex"]);
    expect(writeCodexKey.mock.calls[0][1].CODEX_HOME).toBe(before.home);
    expect(writeCodexKey.mock.calls[0][2]).toBe(KEY2);
    const after = accountFrom(await controller.store.read(), key.id);
    expect(after.identityKey).toBe(keyIdentity(KEY2));
    expect(after.generation).toBe(before.generation + 1);
    expect(after.keyHint).toBe("…" + KEY2.slice(-4));
  });

  it("refuses replacing with another account's key or an invalid key without echoing the key", async () => {
    const { controller, root } = await start();
    const first = await controller.addKey("claude", "First", KEY);
    const second = await controller.addKey("claude", "Second", KEY2);

    const dupError = await expectError(controller.replaceKey(second.id, KEY));
    expect(dupError.message).toBe("This key is already added as First.");
    expectNoKeyPart(dupError.message, KEY);

    check.mockResolvedValueOnce({ status: "rejected" });
    const rejError = await expectError(controller.replaceKey(second.id, KEY3));
    expect(rejError.message).toBe("The key was rejected.");
    expectNoKeyPart(rejError.message, KEY3);

    check.mockResolvedValueOnce({ status: "unverified" });
    const unvError = await expectError(controller.replaceKey(second.id, KEY3));
    expect(unvError.message).toBe("Could not verify the key; try again.");
    expectNoKeyPart(unvError.message, KEY3);

    // Existing key remains untouched after failed replaces.
    expect(await readKeyFile(root, second.id)).toBe(KEY2);
    expect(accountFrom(await controller.store.read(), first.id).identityKey).toBe(keyIdentity(KEY));
    expect(accountFrom(await controller.store.read(), second.id).identityKey).toBe(keyIdentity(KEY2));
  });

  it("serialises concurrent replaceKey of two accounts with the same new key and keeps the loser's old secret", async () => {
    const { controller, root } = await start();
    const first = await controller.addKey("claude", "First", KEY);
    const second = await controller.addKey("claude", "Second", KEY2);

    // Hold both verifications until both have entered replaceKey so they race on the same new key.
    let checksStarted = 0;
    let releaseChecks!: () => void;
    const bothChecking = new Promise<void>(resolve => { releaseChecks = resolve; });
    check.mockImplementation(async () => {
      if (++checksStarted === 2) releaseChecks();
      await bothChecking;
      return { status: "ready", models: ["m-new"] };
    });

    const results = await Promise.allSettled([
      controller.replaceKey(first.id, KEY3),
      controller.replaceKey(second.id, KEY3),
    ]);
    const fulfilled = results.filter(r => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0].reason as Error).message).toMatch(/^This key is already added as (First|Second)\.$/);

    const firstWon = results[0].status === "fulfilled";
    expect(await readKeyFile(root, first.id)).toBe(firstWon ? KEY3 : KEY);
    expect(await readKeyFile(root, second.id)).toBe(firstWon ? KEY2 : KEY3);
  });

  it("serialises concurrent addKey of the same key so only one account is created", async () => {
    const { controller, root } = await start();
    let checksStarted = 0;
    let releaseChecks!: () => void;
    const bothChecking = new Promise<void>(resolve => { releaseChecks = resolve; });
    check.mockImplementation(async () => {
      if (++checksStarted === 2) releaseChecks();
      await bothChecking;
      return { status: "ready", models: ["m-1"] };
    });

    const results = await Promise.allSettled([
      controller.addKey("claude", "First", KEY),
      controller.addKey("claude", "Second", KEY),
    ]);
    const fulfilled = results.filter(r => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0].reason as Error).message).toMatch(/^This key is already added as (First|Second)\.$/);
    const keyAccounts = (await controller.store.read()).accounts.filter(a => a.kind === "apiKey");
    expect(keyAccounts).toHaveLength(1);
    expect(await readdir(join(root, "keys"))).toEqual([keyAccounts[0].id]);
  });

  it("removes the Claude key file when commit fails after writeKeyFile and preserves the original error if rollback throws", async () => {
    const { controller, root } = await start();
    const realChange = controller.store.change.bind(controller.store);
    let changeCalls = 0;
    vi.spyOn(controller.store, "change").mockImplementation(async operation => {
      changeCalls++;
      // 1st change is store.add; 2nd change is the commit after writeKeyFile.
      if (changeCalls === 2) throw new Error("commit boom");
      return realChange(operation);
    });

    await expect(controller.addKey("claude", "Backup", KEY)).rejects.toThrow("commit boom");
    expect((await controller.store.read()).accounts.filter(a => a.kind === "apiKey")).toEqual([]);
    expect(await readdir(join(root, "keys")).catch(() => [])).toEqual([]);

    // If rollback itself throws, log one clean line without paths/key and rethrow the original error.
    vi.restoreAllMocks();
    const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const realChange2 = controller.store.change.bind(controller.store);
    let changeCalls2 = 0;
    vi.spyOn(controller.store, "change").mockImplementation(async operation => {
      changeCalls2++;
      if (changeCalls2 === 2) throw new Error("original commit failure");
      if (changeCalls2 === 3) throw new Error("rollback store failure");
      return realChange2(operation);
    });
    try {
      await expect(controller.addKey("claude", "Backup2", KEY2)).rejects.toThrow("original commit failure");
      expect(errLog).toHaveBeenCalledTimes(1);
      const logged = String(errLog.mock.calls[0]?.[0]);
      expect(logged).not.toContain(root);
      expectNoKeyPart(logged, KEY2);
    } finally {
      errLog.mockRestore();
    }
  });

  it("restores the previous Claude key file and Codex auth.json when replaceKey commit fails", async () => {
    const { controller, root } = await start();
    const claudeKey = await controller.addKey("claude", "Claude Backup", KEY);
    const codexKey = await controller.addKey("codex", "Codex Backup", KEY);
    const codexStored = accountFrom(await controller.store.read(), codexKey.id);
    const originalAuth = JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: KEY });
    await writeFile(join(codexStored.home, "auth.json"), originalAuth, { mode: 0o600 });
    writeCodexKey.mockImplementation(async (_cmd, env, newKey) => {
      await writeFile(join(env.CODEX_HOME!, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: newKey }), { mode: 0o600 });
    });

    const changeSpy = vi.spyOn(controller.store, "change").mockRejectedValueOnce(new Error("claude commit failed"));
    await expect(controller.replaceKey(claudeKey.id, KEY2)).rejects.toThrow("claude commit failed");
    expect(await readKeyFile(root, claudeKey.id)).toBe(KEY);

    changeSpy.mockRejectedValueOnce(new Error("codex commit failed"));
    await expect(controller.replaceKey(codexKey.id, KEY2)).rejects.toThrow("codex commit failed");
    expect(await readFile(join(codexStored.home, "auth.json"), "utf8")).toBe(originalAuth);
  });

  it("checks a Claude key against the provider and keeps its models on a failed check", async () => {
    const { controller, root } = await start();
    const key = await controller.addKey("claude", "Backup", KEY);
    const gen = accountFrom(await controller.store.read(), key.id).generation;

    check.mockResolvedValueOnce({ status: "ready", models: ["m-2"] });
    expect(await controller.checkAccount(key.id)).toMatchObject({ authStatus: "ready", models: ["m-2"], generation: gen });

    check.mockResolvedValueOnce({ status: "unverified" });
    expect(await controller.checkAccount(key.id)).toMatchObject({ authStatus: "error", models: ["m-2"], generation: gen });

    check.mockResolvedValueOnce({ status: "rejected" });
    expect(await controller.checkAccount(key.id)).toMatchObject({ authStatus: "needs_auth", models: ["m-2"], generation: gen });

    await removeKeyFile(root, key.id);
    check.mockClear();
    expect(await controller.checkAccount(key.id)).toMatchObject({ authStatus: "needs_auth", models: ["m-2"], generation: gen });
    expect(check).not.toHaveBeenCalled();

    expect(mocks.probeAccount).not.toHaveBeenCalled();
    expect(mocks.renewExpiredClaudeToken).not.toHaveBeenCalled();
  });

  it("checks a Codex key from auth.json, trimming whitespace before comparing identity", async () => {
    const { controller } = await start();
    const key = await controller.addKey("codex", "Codex Key", KEY);
    const stored = accountFrom(await controller.store.read(), key.id);

    // Missing auth.json → needs_auth
    expect(await controller.checkAccount(key.id)).toMatchObject({ authStatus: "needs_auth", models: ["m-1"] });

    // Untrimmed key in auth.json still matches the stored trimmed identity without bumping generation
    await writeFile(join(stored.home, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: `  ${KEY}\n` }));
    check.mockResolvedValueOnce({ status: "ready", models: ["gpt-5"] });
    const checked = await controller.checkAccount(key.id);
    expect(checked).toMatchObject({ authStatus: "ready", models: ["gpt-5"], generation: stored.generation, identityKey: keyIdentity(KEY) });
    expect(check).toHaveBeenLastCalledWith("codex", KEY);
    expect(mocks.probeAccount).not.toHaveBeenCalled();
  });

  it("does not refresh subscription usage when finishLogin checks a key", async () => {
    const { controller } = await start();
    const key = await controller.addKey("claude", "Backup", KEY);
    check.mockResolvedValueOnce({ status: "ready", models: ["m-2"] });
    const result = await controller.finishLogin(key.id);
    expect(result).toMatchObject({ id: key.id, authStatus: "ready" });
    expect(mocks.usage.refresh).not.toHaveBeenCalled();
  });

  it("keeps keys out of defaults, sign-in, limits and Paseo's usage list", async () => {
    const { controller } = await start();
    const key = await controller.addKey("claude", "Backup", KEY);
    await expect(controller.setDefault("claude", key.id)).rejects.toThrow("An API key cannot be the default.");
    await expect(controller.startLogin(paseo, key.id)).rejects.toThrow("An API key has no sign-in. Use Replace key instead.");
    await expect(controller.login(paseo, key.id)).rejects.toThrow("An API key has no sign-in. Use Replace key instead.");
    expect((await controller.quotaAccounts()).some(a => a.id === key.id)).toBe(false);
    expect((await controller.quotaAccounts({ verifyAccountId: key.id })).some(a => a.id === key.id)).toBe(false);
    expect(discoverAccounts(await controller.store.read(), { kind: "global" }).map(a => a.input)).not.toContainEqual({ accountId: key.id });
  });

  it("deletes the key file with the account and skips Keychain credential removal", async () => {
    const { controller, root } = await start();
    const key = await controller.addKey("claude", "Backup", KEY);
    await controller.remove(key.id);
    expect(await readKeyFile(root, key.id)).toBeNull();
    expect(mocks.removeAccountCredentials).not.toHaveBeenCalled();
    expect((await controller.store.read()).accounts.some(a => a.id === key.id)).toBe(false);
  });

  it("refuses removal when the keys directory has been redirected", async () => {
    const { controller, root } = await start();
    const key = await controller.addKey("claude", "Backup", KEY);
    const outside = join(root, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, key.id), "keep");
    await rm(join(root, "keys"), { recursive: true, force: true });
    await symlink(outside, join(root, "keys"));

    await expect(controller.remove(key.id)).rejects.toThrow(/redirected/);
    expect(await readFile(join(outside, key.id), "utf8")).toBe("keep");
    expect((await controller.store.read()).accounts.some(a => a.id === key.id)).toBe(true);
  });

  it("closes Continue on an API key for a provider whose default is cleared", async () => {
    const { controller } = await start();
    await controller.setKeyFallback("claude", true);
    await controller.setKeyFallback("codex", true);
    await controller.setDefault("claude", null);
    expect((await controller.store.read()).keyFallback).toEqual({ claude: false, codex: true });
  });

  it("toggles keyFallback per provider", async () => {
    const { controller } = await start();
    expect((await controller.store.read()).keyFallback).toEqual({ claude: false, codex: false });
    await controller.setKeyFallback("claude", true);
    expect((await controller.store.read()).keyFallback).toEqual({ claude: true, codex: false });
    await controller.setKeyFallback("codex", true);
    await controller.setKeyFallback("claude", false);
    expect((await controller.store.read()).keyFallback).toEqual({ claude: false, codex: true });
  });

  it("wires addApiKey, replaceApiKey and setKeyFallback RPC handlers in index.server.ts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "account-controller-rpc-"));
    roots.push(dir);
    vi.stubEnv("PASEO_HOME", dir);
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(dir, "source-claude"));
    vi.stubEnv("CODEX_HOME", join(dir, "source-codex"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4-5" }], has_more: false }), { status: 200 })),
    );

    const handlers = new Map<string, (input: unknown, context: { paseo: PaseoApi }) => Promise<unknown>>();
    const dispose = contribute({
      handle: (contract: { name: string }, handler: (input: unknown, context: { paseo: PaseoApi }) => Promise<unknown>) => {
        handlers.set(contract.name, handler);
      },
      before: () => () => {},
      on: () => () => {},
    } as never);

    try {
      const store = new AccountStore(join(dir, "account-switcher"));
      await vi.waitFor(async () => expect((await store.read()).accounts.length).toBeGreaterThan(0));

      expect(handlers.has(rpc.addApiKey.name)).toBe(true);
      expect(handlers.has(rpc.replaceApiKey.name)).toBe(true);
      expect(handlers.has(rpc.setKeyFallback.name)).toBe(true);

      const added = (await handlers.get(rpc.addApiKey.name)!({ provider: "claude", label: "Backup", key: KEY }, { paseo })) as rpc.Account;
      expect(added).toMatchObject({ kind: "apiKey", label: "Backup", keyHint: "…" + KEY.slice(-4), authStatus: "ready" });
      expect(mocks.prepareRuntime).toHaveBeenCalled();

      const replaced = (await handlers.get(rpc.replaceApiKey.name)!({ accountId: added.id, key: KEY2 }, { paseo })) as rpc.Account;
      expect(replaced).toMatchObject({ id: added.id, kind: "apiKey", keyHint: "…" + KEY2.slice(-4), authStatus: "ready" });

      expect(await handlers.get(rpc.setKeyFallback.name)!({ provider: "claude", enabled: true }, { paseo })).toEqual({});
      expect((await store.read()).keyFallback).toEqual({ claude: true, codex: false });
    } finally {
      await dispose();
    }
  });
});
