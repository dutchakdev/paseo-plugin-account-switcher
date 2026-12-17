import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import type { PathLike } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import type { PaseoApi } from "@getpaseo/client";

const mocks = vi.hoisted(() => ({
  launchLogin: vi.fn(), probeAccount: vi.fn(), removeAccountCredentials: vi.fn(),
  prepareRuntime: vi.fn(), reconcileIntegration: vi.fn(), installIntegration: vi.fn(), execFile: vi.fn(), renewExpiredClaudeToken: vi.fn(),
  failRemovePath: undefined as string | undefined,
  usage: {
    checksEnabled: vi.fn(async () => true),
    start: vi.fn(), close: vi.fn(), invalidate: vi.fn(), refresh: vi.fn(), list: vi.fn(),
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rm: async (path: PathLike, options: Parameters<typeof actual.rm>[1]) => {
      if (String(path) === mocks.failRemovePath) throw Object.assign(new Error("Profile cleanup denied"), { code: "EACCES" });
      return actual.rm(path, options);
    },
  };
});

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(), execFile: mocks.execFile,
}));

vi.mock("../server/auth", () => ({
  launchLogin: mocks.launchLogin, probeAccount: mocks.probeAccount, removeAccountCredentials: mocks.removeAccountCredentials,
  accountCommand: () => ["fixture-cli"], accountEnvironment: () => ({}),
}));
vi.mock("../server/integration", () => ({
  writeLaunchers: async () => {}, prepareRuntime: mocks.prepareRuntime, reconcileIntegration: mocks.reconcileIntegration,
  installIntegration: mocks.installIntegration, restoreIntegration: async () => {},
}));
vi.mock("../server/profiles", () => ({ prepareProfile: async () => {} }));
vi.mock("../server/usage", () => ({ createUsageService: () => mocks.usage, readCredentialVersion: async () => "fixture-version" }));
vi.mock("../server/usage/claude", () => ({ renewExpiredClaudeToken: mocks.renewExpiredClaudeToken }));

import { AccountController } from "../server/controller";
import { AccountStore, accountFrom } from "../server/store";
import { SwitchRefusal } from "../server/switching";
import contribute from "../index.server";

const roots: string[] = [];
const controllers: AccountController[] = [];
const paseo = {
  agents: { ref: () => ({ refresh: async () => ({ agent: { provider: "codex", status: "idle", activeTurn: null, pendingPermissions: [], archivedAt: null } }) }) },
} as unknown as PaseoApi;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.failRemovePath = undefined;
  mocks.launchLogin.mockReset().mockResolvedValue({ workspaceId: "login-workspace", terminalId: "login-terminal" });
  mocks.probeAccount.mockReset().mockResolvedValue({ identityKey: "fixture-account", email: "account@example.test", plan: "plus", authStatus: "ready" });
  mocks.removeAccountCredentials.mockReset().mockResolvedValue(undefined);
  mocks.prepareRuntime.mockReset().mockResolvedValue(undefined);
  mocks.reconcileIntegration.mockReset().mockResolvedValue(undefined);
  mocks.installIntegration.mockReset().mockImplementation(async (_paseo, _store, prepare) => {
    await prepare?.(["codex", "claude"]);
  });
  mocks.renewExpiredClaudeToken.mockReset().mockResolvedValue(false);
  mocks.execFile.mockReset().mockImplementation((...args: unknown[]) => { (args.at(-1) as (error: null, stdout: string) => void)(null, ""); });
  mocks.usage.close.mockResolvedValue(undefined);
  mocks.usage.refresh.mockResolvedValue([]);
  mocks.usage.list.mockResolvedValue([]);
});

afterEach(async () => {
  mocks.failRemovePath = undefined;
  await Promise.all(controllers.splice(0).map(controller => controller.close()));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function newRoot() {
  const root = await mkdtemp(join(tmpdir(), "account-controller-test-"));
  roots.push(root);
  return root;
}

async function start(root?: string) {
  const controller = new AccountController(root ?? await newRoot());
  controllers.push(controller);
  await controller.ready;
  return controller;
}

async function fixture() {
  const controller = await start();
  const account = await controller.store.add("codex", "Managed");
  await mkdir(account.home, { recursive: true });
  return { controller, account };
}

async function loginReceipt(root: string, id: string, loginToken: string, exitCode = 0) {
  await mkdir(join(root, "logins"), { recursive: true });
  await writeFile(join(root, "logins", `${id}.json`), JSON.stringify({ loginToken, exitCode }));
}

describe("persistent login isolation", () => {
  it("admits one login when two clients request the same account concurrently", async () => {
    const { controller, account } = await fixture();
    const attempts = await Promise.allSettled([controller.login(paseo, account.id), controller.login(paseo, account.id)]);
    expect(attempts.filter(attempt => attempt.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter(attempt => attempt.status === "rejected")).toHaveLength(1);
    expect(mocks.launchLogin).toHaveBeenCalledOnce();
    expect(accountFrom(await controller.store.read(), account.id).loginToken).toEqual(expect.any(String));
  });

  it("keeps an unfinished login reserved after restart and blocks probes, deletion, apply and default launches", async () => {
    const { controller, account } = await fixture();
    await controller.login(paseo, account.id);
    const token = accountFrom(await controller.store.read(), account.id).loginToken;
    await controller.close();
    const restarted = await start(controller.store.root);
    expect(accountFrom(await restarted.store.read(), account.id).loginToken).toBe(token);
    await expect(restarted.login(paseo, account.id)).rejects.toThrow(/Sign-in is already open/);
    await expect(restarted.checkAccount(account.id)).rejects.toThrow(/Finish signing in/);
    await expect(restarted.remove(account.id)).rejects.toThrow(/Finish signing in/);
    await restarted.store.change(registry => { registry.integration.enabled = true; registry.defaults.codex = account.id; });
    const switcher = restarted.switcher(paseo);
    await switcher.prepare("agent-one", account.id);
    await expect(switcher.apply("agent-one")).rejects.toThrow(/Finish signing in/);
    await expect(switcher.bindNewAgent("agent-two", "codex")).rejects.toThrow(/Default account sign-in/);
    expect((await restarted.store.read()).bindings.some(binding => binding.agentId === "agent-two")).toBe(false);
    expect(mocks.probeAccount).not.toHaveBeenCalled();
    expect(mocks.removeAccountCredentials).not.toHaveBeenCalled();
    expect(mocks.launchLogin).toHaveBeenCalledOnce();
  });

  it("keeps the lock for a missing or stale completion receipt, then unlocks only the matching login", async () => {
    const { controller, account } = await fixture();
    await controller.login(paseo, account.id);
    const token = accountFrom(await controller.store.read(), account.id).loginToken!;
    await expect(controller.finishLogin(account.id)).rejects.toThrow(/has not finished yet/);
    await loginReceipt(controller.store.root, account.id, "an-earlier-login");
    await expect(controller.finishLogin(account.id)).rejects.toThrow(/has not finished yet/);
    expect(accountFrom(await controller.store.read(), account.id).loginToken).toBe(token);
    expect(mocks.probeAccount).not.toHaveBeenCalled();
    await loginReceipt(controller.store.root, account.id, token);
    const completed = await controller.finishLogin(account.id);
    expect(completed).toMatchObject({ id: account.id, authStatus: "ready", email: "account@example.test" });
    expect(completed).not.toHaveProperty("loginToken");
    expect(completed).not.toHaveProperty("identityKey");
    expect(accountFrom(await controller.store.read(), account.id).loginToken).toBeNull();
    expect(mocks.probeAccount).toHaveBeenCalledOnce();
  });

  it("quarantines accounts with an open login from quota collection", async () => {
    const { controller, account } = await fixture();
    await controller.store.change(registry => { registry.commands = { cursor: null, claude: ["fixture-cli"], codex: ["fixture-cli"] }; });
    await controller.login(paseo, account.id);
    const listed = await controller.quotaAccounts();
    expect(listed.map(item => item.id)).toEqual(["system-claude", "system-codex"]);
    expect(mocks.probeAccount.mock.calls.map(([item]) => item.id)).not.toContain(account.id);
  });

  it("releases a reservation when opening the login terminal fails, so retry works", async () => {
    const { controller, account } = await fixture();
    mocks.launchLogin.mockRejectedValueOnce(new Error("Terminal unavailable"));
    await expect(controller.login(paseo, account.id)).rejects.toThrow("Terminal unavailable");
    expect(accountFrom(await controller.store.read(), account.id).loginToken).toBeNull();
    await expect(controller.login(paseo, account.id)).resolves.toMatchObject({ terminalId: "login-terminal" });
  });
});

describe("expired Claude tokens", () => {
  it("lets the CLI renew before identity verification for limits, at most once per interval", async () => {
    const { controller } = await fixture();
    await controller.store.change(registry => { registry.commands = { claude: ["fixture-cli"], codex: ["fixture-cli"], cursor: null }; });
    mocks.renewExpiredClaudeToken.mockResolvedValue(true);
    await controller.quotaAccounts({ verifyAccountId: "system-claude" });
    await controller.quotaAccounts({ verifyAccountId: "system-claude" });
    await controller.quotaAccounts({ verifyAccountId: "system-codex" });
    expect(mocks.renewExpiredClaudeToken).toHaveBeenCalledOnce();
    expect(mocks.renewExpiredClaudeToken.mock.calls[0][0]).toMatchObject({ id: "system-claude", command: ["fixture-cli"] });
    const probe = mocks.probeAccount.mock.calls.findIndex(([item]) => item.id === "system-claude");
    expect(mocks.renewExpiredClaudeToken.mock.invocationCallOrder[0]).toBeLessThan(mocks.probeAccount.mock.invocationCallOrder[probe]);
  });

  it("checks again on the next verification when the token was still valid", async () => {
    const { controller } = await fixture();
    await controller.store.change(registry => { registry.commands = { claude: ["fixture-cli"], codex: ["fixture-cli"], cursor: null }; });
    await controller.quotaAccounts({ verifyAccountId: "system-claude" });
    await controller.quotaAccounts({ verifyAccountId: "system-claude" });
    expect(mocks.renewExpiredClaudeToken).toHaveBeenCalledTimes(2);
  });
});

describe("provider without a CLI", () => {
  it("refuses new accounts and leaves its accounts out of limits monitoring", async () => {
    const { controller, account } = await fixture();
    await controller.store.change(r => { r.commands = { cursor: null, claude: ["fixture-cli"], codex: ["fixture-cli"] }; r.available.codex = false; });
    await expect(controller.add("codex", "Another")).rejects.toThrow("Codex CLI was not found");
    expect((await controller.store.read()).accounts.filter(row => row.provider === "codex").map(row => row.id)).toEqual(["system-codex", account.id]);
    expect((await controller.quotaAccounts()).map(row => row.id)).toEqual(["system-claude"]);
    await expect(controller.checkAccount(account.id)).rejects.toThrow("Codex CLI was not found");
    expect(mocks.probeAccount).not.toHaveBeenCalled();
    expect(accountFrom(await controller.store.read(), account.id).authStatus).toBe("needs_auth");
  });
});

describe("account deletion retry", () => {
  it("retains the registry and profile when credential cleanup fails", async () => {
    const { controller, account } = await fixture();
    mocks.removeAccountCredentials.mockRejectedValueOnce(new Error("Keychain unavailable"));
    await expect(controller.remove(account.id)).rejects.toThrow("Keychain unavailable");
    expect(accountFrom(await controller.store.read(), account.id).id).toBe(account.id);
    await expect(access(account.home)).resolves.toBeUndefined();
    expect(mocks.usage.invalidate).not.toHaveBeenCalled();
    await controller.remove(account.id);
    expect((await controller.store.read()).accounts.some(item => item.id === account.id)).toBe(false);
    await expect(access(account.home)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains a retryable registry record when profile removal fails after credential cleanup", async () => {
    const { controller, account } = await fixture();
    mocks.failRemovePath = dirname(account.home);
    await expect(controller.remove(account.id)).rejects.toThrow("Profile cleanup denied");
    expect(mocks.removeAccountCredentials).toHaveBeenCalledOnce();
    expect(accountFrom(await controller.store.read(), account.id).id).toBe(account.id);
    expect(mocks.usage.invalidate).not.toHaveBeenCalled();
    mocks.failRemovePath = undefined;
    await controller.remove(account.id);
    expect((await controller.store.snapshot()).accounts.some(item => item.id === account.id)).toBe(false);
    expect(mocks.usage.invalidate).toHaveBeenCalledWith(account.id);
  });
});

describe("unconfirmed session recovery", () => {
  it("protects a pending target from re-login when rollback left the actual account unknown", async () => {
    const { controller, account } = await fixture();
    await controller.store.prepare("rollback-agent", "codex", account.id);
    await controller.store.change(registry => {
      const binding = registry.bindings[0];
      binding.currentAccountId = null;
      binding.launchAccountId = "system-codex";
      binding.status = "error";
    });
    await expect(controller.login(paseo, account.id)).rejects.toThrow(/Switch agents away/);
    expect(mocks.launchLogin).not.toHaveBeenCalled();
    expect(accountFrom(await controller.store.read(), account.id).loginToken).toBeNull();
  });

  it("marks an interrupted switch unknown on startup and preserves its target reservation", async () => {
    const root = await newRoot();
    const store = new AccountStore(root);
    await store.initialize({ claude: join(root, "source-claude"), codex: join(root, "source-codex") });
    const target = await store.add("codex", "Target");
    await store.prepare("interrupted-agent", "codex", target.id);
    await store.change(registry => {
      const binding = registry.bindings[0];
      binding.status = "switching";
      binding.launchAccountId = target.id;
      binding.launchToken = "interrupted-launch";
    });
    const controller = await start(root);
    const binding = (await controller.store.snapshot()).bindings[0];
    expect(binding).toMatchObject({ currentAccountId: null, pendingAccountId: target.id, status: "error" });
    expect(binding.error).toContain("not confirmed");
    const stored = (await controller.store.read()).bindings[0];
    expect(stored.launchAccountId).toBe(target.id);
    await expect(controller.login(paseo, target.id)).rejects.toThrow(/Switch agents away/);
    await expect(controller.remove(target.id)).rejects.toThrow(/used by an agent/);
  });

  it("confirms a new default session only with the matching launch receipt and a live native session", async () => {
    const { controller, account } = await fixture();
    await controller.store.change(registry => { registry.integration.enabled = true; registry.defaults.codex = account.id; });
    await controller.switcher(paseo).bindNewAgent("default-agent", "codex");
    const binding = (await controller.store.read()).bindings[0];
    expect((await controller.snapshot(paseo)).bindings[0].currentAccountId).toBeNull();
    await mkdir(join(controller.store.root, "receipts"), { recursive: true });
    const receiptPath = join(controller.store.root, "receipts", "default-agent.json");
    await writeFile(receiptPath, JSON.stringify({ accountId: account.id, launchToken: "stale-launch" }));
    expect((await controller.snapshot(paseo)).bindings[0].currentAccountId).toBeNull();
    await writeFile(receiptPath, JSON.stringify({ accountId: account.id, launchToken: binding.launchToken }));
    const unavailable = { agents: { ref: () => ({ refresh: async () => null }) } } as unknown as PaseoApi;
    expect((await controller.snapshot(unavailable)).bindings[0].currentAccountId).toBeNull();
    expect((await controller.snapshot(paseo)).bindings[0].currentAccountId).toBe(account.id);
  });
});

function completeAgentPage(ids: string[], nextCursor: string | null = null) {
  return { entries: ids.map(id => ({ agent: { id, archivedAt: id.startsWith("archived") ? "2026-09-16T00:00:00Z" : null } })), pageInfo: { hasMore: nextCursor !== null, nextCursor, prevCursor: null } };
}

// Paseo answers null for an agent that is gone.
const goneAgents = { ref: () => ({ refresh: async () => null }) };

describe("deleted agent reconciliation", () => {
  it("protects the default before registration, then releases it after observed registration and deletion", async () => {
    const { controller, account } = await fixture();
    await controller.setDefault("codex", account.id);
    await controller.store.change(r => { r.integration.enabled = true; });
    await controller.switcher(paseo).bindNewAgent("creating-agent", "codex");
    const host = { agents: { ...paseo.agents, ...goneAgents, list: async () => completeAgentPage([]) } } as unknown as PaseoApi;
    await controller.snapshot(host);
    expect((await controller.store.read()).bindings[0]).toMatchObject({ agentId: "creating-agent", registrationObserved: false, launchAccountId: account.id });
    await expect(controller.remove(account.id, host)).rejects.toThrow(/used/);
    await controller.observeAgentRegistration("creating-agent");
    await controller.snapshot(host);
    expect((await controller.store.read()).bindings).toEqual([]);
  });

  describe("an agent that never appeared", () => {
    const nobody = { agents: { ...paseo.agents, ...goneAgents, list: async () => completeAgentPage([]) } } as unknown as PaseoApi;
    afterEach(() => { vi.useRealTimers(); });
    // Past the wait for a creation that Paseo never reports as failed.
    const tenMinutesLater = () => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + 10 * 60_000 + 1); };
    async function failedStart(requested: string | null = null) {
      const { controller, account } = await fixture();
      await controller.store.change(r => { r.integration.enabled = true; });
      if (!requested) await controller.setDefault("codex", account.id);
      await controller.switcher(paseo).bindNewAgent("failed-agent", "codex", null, requested);
      await controller.setDefault("codex", null);
      return { controller, account };
    }

    it("holds its account while the creation may still be under way", async () => {
      const { controller, account } = await failedStart();
      await expect(controller.remove(account.id, nobody)).rejects.toThrow(/used by an agent/);
      expect((await controller.store.read()).bindings.map(b => b.agentId)).toEqual(["failed-agent"]);
    });

    it("releases its account for removal once the creation cannot still be under way", async () => {
      const { controller, account } = await failedStart();
      tenMinutesLater();
      await controller.remove(account.id, nobody);
      const state = await controller.store.read();
      expect(state.bindings).toEqual([]);
      expect(state.accounts.some(a => a.id === account.id)).toBe(false);
    });

    it("releases an account named at the creation the same way", async () => {
      const { controller, account } = await failedStart("Managed");
      expect((await controller.store.read()).bindings[0]).toMatchObject({ agentId: "failed-agent", launchAccountId: account.id });
      tenMinutesLater();
      await controller.remove(account.id, nobody);
      expect((await controller.store.read()).bindings).toEqual([]);
    });

    it("releases its account for signing in again", async () => {
      const { controller, account } = await failedStart();
      await expect(controller.login(nobody, account.id)).rejects.toThrow(/Switch agents away/);
      tenMinutesLater();
      await expect(controller.login(nobody, account.id)).resolves.toMatchObject({ terminalId: "login-terminal" });
    });

    it("gives a binding from an earlier release, which has no time, the same wait", async () => {
      const { controller, account } = await failedStart();
      await controller.store.change(r => { delete r.bindings[0].boundAt; });
      tenMinutesLater();
      await expect(controller.remove(account.id, nobody)).rejects.toThrow(/used by an agent/);
      vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
      await controller.remove(account.id, nobody);
      expect((await controller.store.read()).bindings).toEqual([]);
    });

    it("keeps the binding of an agent that appeared after all", async () => {
      const { controller, account } = await failedStart();
      tenMinutesLater();
      const appeared = { agents: { ...paseo.agents, list: async () => completeAgentPage(["failed-agent"]) } } as unknown as PaseoApi;
      await expect(controller.remove(account.id, appeared)).rejects.toThrow(/used by an agent/);
      expect((await controller.store.read()).bindings[0]).toMatchObject({ agentId: "failed-agent", registrationObserved: true });
    });

    // What the launcher writes as the CLI starts.
    async function launched(controller: AccountController, content: string) {
      await mkdir(join(controller.store.root, "receipts"), { recursive: true });
      await writeFile(join(controller.store.root, "receipts", "failed-agent.json"), content);
    }
    const receiptOf = (pid: number) => JSON.stringify({ accountId: "any", launchToken: "any", pid, at: "2026-10-31T00:00:00Z" });

    it("holds its account past the wait while the CLI of that launch still runs", async () => {
      const { controller, account } = await failedStart();
      await launched(controller, receiptOf(process.pid));
      tenMinutesLater();
      await expect(controller.remove(account.id, nobody)).rejects.toThrow(/used by an agent/);
      expect((await controller.store.read()).bindings.map(b => b.agentId)).toEqual(["failed-agent"]);
    });

    it("releases its account once that CLI has exited", async () => {
      const { controller, account } = await failedStart();
      await launched(controller, receiptOf(spawnSync(process.execPath, ["-e", ""]).pid));
      tenMinutesLater();
      await controller.remove(account.id, nobody);
      expect((await controller.store.read()).bindings).toEqual([]);
    });

    it("releases its account when the receipt's PID went to a later process", async () => {
      const { controller, account } = await failedStart();
      await launched(controller, receiptOf(process.pid));
      mocks.execFile.mockImplementation((...args: unknown[]) => {
        (args.at(-1) as (error: null, result: { stdout: string }) => void)(null, { stdout: "Sat Oct 31 20:04:51 2026\n" });
      });
      tenMinutesLater();
      await controller.remove(account.id, nobody);
      expect((await controller.store.read()).bindings).toEqual([]);
    });

    it.each([["cannot be read", "{"], ["names no process", JSON.stringify({ accountId: "any", launchToken: "any" })]])("holds its account when the launch receipt %s", async (_, content) => {
      const { controller, account } = await failedStart();
      await launched(controller, content);
      tenMinutesLater();
      await expect(controller.remove(account.id, nobody)).rejects.toThrow(/used by an agent/);
    });

    it("keeps the binding of an agent that the list leaves out and Paseo still knows", async () => {
      const { controller, account } = await failedStart();
      tenMinutesLater();
      const background = { agents: { ...paseo.agents, list: async () => completeAgentPage([]) } } as unknown as PaseoApi;
      await expect(controller.remove(account.id, background)).rejects.toThrow(/used by an agent/);
      expect((await controller.store.read()).bindings[0]).toMatchObject({ agentId: "failed-agent", registrationObserved: true });
    });

    it("keeps the binding when the agent cannot be looked up", async () => {
      const { controller, account } = await failedStart();
      tenMinutesLater();
      const unknown = { agents: { ...paseo.agents, list: async () => completeAgentPage([]), ref: () => ({ refresh: async () => { throw new Error("offline"); } }) } } as unknown as PaseoApi;
      await expect(controller.remove(account.id, unknown)).rejects.toThrow(/used by an agent/);
      expect((await controller.store.read()).bindings[0]).toMatchObject({ agentId: "failed-agent", registrationObserved: false });
    });

    it("keeps the binding when the agent list is incomplete", async () => {
      const { controller, account } = await failedStart();
      tenMinutesLater();
      const offline = { agents: { ...paseo.agents, list: async () => { throw new Error("offline"); } } } as unknown as PaseoApi;
      await expect(controller.remove(account.id, offline)).rejects.toThrow(/used by an agent/);
      expect((await controller.store.read()).bindings.map(b => b.agentId)).toEqual(["failed-agent"]);
    });
  });

  it("keeps the binding of a registered agent that the list leaves out", async () => {
    const { controller, account } = await fixture();
    await controller.store.prepare("background-agent", "codex", account.id);
    await controller.store.change(r => { r.bindings[0].currentAccountId = account.id; r.bindings[0].registrationObserved = true; });
    const background = { agents: { ...paseo.agents, list: async () => completeAgentPage([]) } } as unknown as PaseoApi;
    await controller.snapshot(background);
    expect((await controller.store.read()).bindings.map(b => b.agentId)).toEqual(["background-agent"]);
  });

  it("releases deleted-agent bindings for login while retaining archived agents across every page", async () => {
    const { controller, account } = await fixture();
    await controller.store.prepare("deleted-agent", "codex", account.id);
    await controller.store.change(r => { r.bindings[0].currentAccountId = account.id; r.bindings[0].launchAccountId = account.id; });
    await controller.store.prepare("archived-agent", "codex", "system-codex");
    const list = vi.fn().mockResolvedValueOnce(completeAgentPage(["active-agent"], "second-page")).mockResolvedValueOnce(completeAgentPage(["archived-agent"]));
    const host = { agents: { ...paseo.agents, ...goneAgents, list } } as unknown as PaseoApi;
    await expect(controller.login(host, account.id)).resolves.toMatchObject({ terminalId: "login-terminal" });
    expect((await controller.store.read()).bindings.map(b => b.agentId)).toEqual(["archived-agent"]);
    expect(list).toHaveBeenNthCalledWith(1, { filter: { includeArchived: true }, page: { limit: 200 } });
    expect(list).toHaveBeenNthCalledWith(2, { filter: { includeArchived: true }, page: { limit: 200, cursor: "second-page" } });
  });

  it("lets the removal RPC path clear a deleted binding but protects an archived binding", async () => {
    const { controller, account } = await fixture();
    await controller.store.prepare("deleted-agent", "codex", account.id);
    const host = { agents: { ...paseo.agents, ...goneAgents, list: async () => completeAgentPage([]) } } as unknown as PaseoApi;
    await controller.remove(account.id, host);
    expect((await controller.store.read()).accounts.some(a => a.id === account.id)).toBe(false);
    const archivedAccount = await controller.store.add("codex", "Archived owner");
    await controller.store.prepare("archived-agent", "codex", archivedAccount.id);
    const archivedHost = { agents: { ...paseo.agents, list: async () => completeAgentPage(["archived-agent"]) } } as unknown as PaseoApi;
    await expect(controller.remove(archivedAccount.id, archivedHost)).rejects.toThrow(/used by an agent/);
  });

  it.each(["request error", "missing page cursor", "repeated page cursor", "duplicate entries"])("retains every binding after an incomplete listing: %s", async failure => {
    const { controller, account } = await fixture(); await controller.store.prepare("protected-agent", "codex", account.id);
    const list = vi.fn();
    if (failure === "request error") list.mockResolvedValueOnce(completeAgentPage([], "next")).mockRejectedValueOnce(new Error("offline"));
    else if (failure === "missing page cursor") list.mockResolvedValue({ entries: [], pageInfo: { hasMore: true, nextCursor: null } });
    else if (failure === "duplicate entries") list.mockResolvedValueOnce(completeAgentPage(["duplicate"], "next")).mockResolvedValueOnce(completeAgentPage(["duplicate"]));
    else list.mockResolvedValue(completeAgentPage([], "same-page"));
    await controller.snapshot({ agents: { ...paseo.agents, list } } as unknown as PaseoApi);
    expect((await controller.store.read()).bindings.map(b => b.agentId)).toEqual(["protected-agent"]);
  });

  it("preserves bindings created while the full listing is in flight", async () => {
    const { controller, account } = await fixture(); await controller.store.prepare("deleted-agent", "codex", account.id);
    let finish!: (value: ReturnType<typeof completeAgentPage>) => void, started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const list = vi.fn(() => { started(); return new Promise<ReturnType<typeof completeAgentPage>>(resolve => { finish = resolve; }); });
    const snapshot = controller.snapshot({ agents: { ...paseo.agents, ...goneAgents, list } } as unknown as PaseoApi);
    await entered; await controller.store.prepare("new-agent", "codex", account.id); finish(completeAgentPage([])); await snapshot;
    expect((await controller.store.read()).bindings.map(b => b.agentId)).toEqual(["new-agent"]);
  });
});

describe("confirmation token lifecycle", () => {
  it("consumes a successful confirmation and never resurrects its receipt after integration is disabled", async () => {
    const { controller, account } = await fixture();
    await controller.store.change(r => { r.integration.enabled = true; r.defaults.codex = account.id; });
    await controller.switcher(paseo).bindNewAgent("receipt-agent", "codex");
    const token = (await controller.store.read()).bindings[0].launchToken;
    await mkdir(join(controller.store.root, "receipts"), { recursive: true });
    await writeFile(join(controller.store.root, "receipts", "receipt-agent.json"), JSON.stringify({ accountId: account.id, launchToken: token }));
    await controller.snapshot(paseo);
    expect((await controller.store.read()).bindings[0]).toMatchObject({ currentAccountId: account.id, launchToken: null });
    await controller.integration(paseo, false);
    await controller.store.change(r => { r.integration.enabled = true; });
    await controller.store.prepare("receipt-agent", "codex", "system-codex");
    expect((await controller.snapshot(paseo)).bindings[0].currentAccountId).toBeNull();
    expect((await controller.store.read()).bindings[0].launchToken).toBeNull();
  });

  // Disabling integration parks every non-system binding as unconfirmed and pending its old account. Re-enabling must not
  // leave them there: the launcher would start them on that account again, and the account stays reserved, so it can never
  // sign in again or be removed, even when every such agent is closed. A chat whose CLI still runs keeps that account.
  describe("bindings parked by disabling integration", () => {
    async function parkedAgent(receiptPid?: number) {
      const { controller, account } = await fixture();
      await controller.store.change(r => { r.integration.enabled = true; });
      await controller.store.prepare("parked-agent", "codex", account.id);
      await controller.store.change(r => { const b = r.bindings[0]; b.currentAccountId = account.id; b.launchAccountId = account.id; b.pendingAccountId = null; });
      if (receiptPid !== undefined) {
        await mkdir(join(controller.store.root, "receipts"), { recursive: true });
        await writeFile(join(controller.store.root, "receipts", "parked-agent.json"), JSON.stringify({ accountId: account.id, launchToken: null, pid: receiptPid, at: new Date().toISOString() }));
      }
      await controller.integration(paseo, false);
      expect((await controller.store.read()).bindings[0]).toMatchObject({ currentAccountId: null, pendingAccountId: account.id, status: "error" });
      return { controller, account };
    }

    it("moves one whose CLI stopped to the system CLI and frees the account", async () => {
      const { controller, account } = await parkedAgent(spawnSync(process.execPath, ["-e", ""]).pid!);
      await controller.integration(paseo, true);
      const binding = (await controller.store.read()).bindings[0];
      expect(binding).toMatchObject({ currentAccountId: null, pendingAccountId: null, launchAccountId: "system-codex", status: "ready", error: null });
      expect(binding.launchToken).toEqual(expect.any(String));
      await expect(controller.login(paseo, account.id)).resolves.toBeDefined();
    });

    it("moves one that never launched through the plugin to the system CLI", async () => {
      const { controller } = await parkedAgent();
      await controller.integration(paseo, true);
      expect((await controller.store.read()).bindings[0]).toMatchObject({ pendingAccountId: null, launchAccountId: "system-codex", status: "ready" });
    });

    it("keeps an idle chat whose CLI still runs on the account that CLI uses", async () => {
      const { controller, account } = await parkedAgent(process.pid);
      await controller.integration(paseo, true);
      const binding = (await controller.store.read()).bindings[0];
      expect(binding).toMatchObject({ currentAccountId: account.id, pendingAccountId: null, launchAccountId: account.id, launchToken: null, status: "ready", error: null });
      await expect(controller.login(paseo, account.id)).rejects.toThrow();
    });

    it("gives a launch that overlaps re-enabling the account the registry ends on", async () => {
      const { controller } = await parkedAgent(spawnSync(process.execPath, ["-e", ""]).pid!);
      // The agent relaunches as soon as Paseo runs the launcher again, before the integration change returns.
      mocks.installIntegration.mockImplementation(async (_paseo, store: AccountStore, prepare) => {
        await prepare(["codex"]);
        await store.change(r => { r.integration.enabled = true; });
        const b = (await store.read()).bindings[0];
        await writeFile(join(store.root, "receipts", "parked-agent.json"), JSON.stringify({ accountId: b.launchAccountId ?? b.currentAccountId, launchToken: b.launchToken, pid: process.pid, at: new Date().toISOString() }));
      });
      await controller.integration(paseo, true);
      expect((await controller.store.read()).bindings[0]).toMatchObject({ launchAccountId: "system-codex", status: "ready" });
      await controller.snapshot(paseo);
      expect((await controller.store.read()).bindings[0]).toMatchObject({ currentAccountId: "system-codex", launchToken: null, status: "ready" });
    });

    it("preserves a launch made during an unconfirmed enable and recovers it on retry", async () => {
      const { controller } = await parkedAgent();
      await mkdir(join(controller.store.root, "receipts"), { recursive: true });
      mocks.installIntegration.mockImplementationOnce(async (_paseo, store: AccountStore, prepare) => {
        await prepare(["codex"]);
        const b = (await store.read()).bindings[0];
        await writeFile(join(store.root, "receipts", "parked-agent.json"), JSON.stringify({
          accountId: b.launchAccountId, launchToken: b.launchToken, pid: process.pid, at: new Date().toISOString(),
        }));
        throw new Error("Could not confirm Paseo provider integration.");
      });
      await expect(controller.integration(paseo, true)).rejects.toThrow("Could not confirm Paseo provider integration.");
      expect((await controller.store.read()).bindings[0]).toMatchObject({
        launchAccountId: "system-codex", currentAccountId: null, status: "error",
      });
      await controller.integration(paseo, true);
      expect((await controller.store.read()).bindings[0]).toMatchObject({
        launchAccountId: "system-codex", currentAccountId: "system-codex", status: "ready",
      });
    });

    it("leaves one parked when enabling integration fails before preparing a launch", async () => {
      const { controller, account } = await parkedAgent();
      mocks.installIntegration.mockRejectedValue(new Error("Paseo did not apply provider integration."));
      await expect(controller.integration(paseo, true)).rejects.toThrow("Paseo did not apply provider integration.");
      expect((await controller.store.read()).bindings[0]).toMatchObject({ currentAccountId: null, pendingAccountId: account.id, launchAccountId: account.id, launchToken: null, status: "error" });
    });
  });

  // Agents started with no app open (schedules, heartbeats, `paseo run`) are never confirmed by the app's polling.
  it("names the account an agent runs on, confirming an unconfirmed launch by its receipt", async () => {
    const { controller, account } = await fixture();
    await controller.store.change(r => { r.integration.enabled = true; r.defaults.codex = account.id; });
    expect(await controller.accountOf(paseo, "never-bound", "codex")).toBe("system-codex");
    await controller.switcher(paseo).bindNewAgent("scheduled", "codex");
    expect(await controller.accountOf(paseo, "scheduled", "claude")).toBe("system-claude");
    const token = (await controller.store.read()).bindings[0].launchToken;
    // No receipt yet: the agent is on no known account, and nothing changes.
    expect(await controller.accountOf(paseo, "scheduled", "codex")).toBeNull();
    expect((await controller.store.read()).bindings[0]).toMatchObject({ currentAccountId: null, launchToken: token });
    await mkdir(join(controller.store.root, "receipts"), { recursive: true });
    await writeFile(join(controller.store.root, "receipts", "scheduled.json"), JSON.stringify({ accountId: account.id, launchToken: token }));
    const starting = { agents: { ref: () => ({ refresh: async () => ({ agent: { status: "initializing" } }) }) } } as unknown as PaseoApi;
    expect(await controller.accountOf(starting, "scheduled", "codex")).toBeNull();
    expect(await controller.accountOf(paseo, "scheduled", "codex")).toBe(account.id);
    // Confirmed for good, as the app's polling would have done.
    expect((await controller.store.read()).bindings[0]).toMatchObject({ currentAccountId: account.id, launchToken: null, registrationObserved: true });
    expect(await controller.accountOf(starting, "scheduled", "codex")).toBe(account.id);
  });

  // Paseo marks an agent "error" when a turn fails, before the plugin's turn_ended hook runs. The launcher writes the
  // receipt when it starts the CLI, so a matching receipt still names the account the agent started on.
  it("confirms a launch for failover after a failed turn left the agent in error, while the Accounts list still waits", async () => {
    const { controller, account } = await fixture();
    await controller.store.change(r => { r.integration.enabled = true; r.defaults.codex = account.id; });
    await controller.switcher(paseo).bindNewAgent("failed-first", "codex");
    const token = (await controller.store.read()).bindings[0].launchToken;
    await mkdir(join(controller.store.root, "receipts"), { recursive: true });
    await writeFile(join(controller.store.root, "receipts", "failed-first.json"), JSON.stringify({ accountId: account.id, launchToken: token }));
    const failed = { agents: { ref: () => ({ refresh: async () => ({ agent: { status: "error" } }) }) } } as unknown as PaseoApi;
    expect((await controller.snapshot(failed)).bindings[0].currentAccountId).toBeNull();
    expect(await controller.accountOf(failed, "failed-first", "codex")).toBe(account.id);
    expect((await controller.store.read()).bindings[0]).toMatchObject({ currentAccountId: account.id, launchToken: null });
  });

  it("offers the switch when an unconfirmed Codex agent's first turn fails on a used-up account", async () => {
    const root = await newRoot(), home = join(root, "account-switcher");
    vi.stubEnv("PASEO_HOME", root);
    const on = new Map<string, (event: unknown, context: unknown) => Promise<unknown>>();
    const dispose = contribute({ handle: () => {}, before: () => () => {}, on: (name: string, handler: never) => { on.set(name, handler); return () => {}; } } as never);
    try {
      const store = new AccountStore(home);
      // Initialized by the plugin's controller: wait for its registry before changing it.
      await vi.waitFor(async () => expect((await store.read()).accounts.length).toBeGreaterThan(0));
      const work = await store.add("codex", "Work"), second = await store.add("codex", "Second"), token = "launch-token";
      await store.change(r => {
        r.integration.enabled = true;
        for (const a of r.accounts) a.authStatus = "ready";
        r.bindings.push({ agentId: "agent-1", provider: "codex", currentAccountId: null, pendingAccountId: null, launchAccountId: work.id, launchToken: token, status: "ready", error: null, registrationObserved: true, returnTo: null });
      });
      await mkdir(join(home, "receipts"), { recursive: true });
      await writeFile(join(home, "receipts", "agent-1.json"), JSON.stringify({ accountId: work.id, launchToken: token }));
      const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
      const reading = (accountId: string, usedPercent: number) => ({ accountId, provider: "codex", status: "ok", plan: null, fetchedAt: null, checkedAt: resetsAt, nextRetryAt: null, error: null,
        windows: [{ id: "5h", label: "5 hours", usedPercent, windowDurationMins: 300, resetsAt, scope: "account" }] });
      mocks.usage.refresh.mockResolvedValue([reading(work.id, 100), reading(second.id, 10)]);
      const appended: { id: string; data: unknown }[] = [];
      const host = { agents: { ref: () => ({
        refresh: async () => ({ agent: { id: "agent-1", provider: "codex", status: "error", model: null } }),
        timeline: { append: async (item: { id: string; data: unknown }) => { appended.push(item); return {}; } },
      }) } };
      await on.get("agent.turn_ended")!({ agent: { id: "agent-1", provider: "codex" }, turnId: "turn-1", outcome: { kind: "failed", error: { message: "Usage limit reached" } }, timeline: [] }, { paseo: host });
      expect(appended).toEqual([expect.objectContaining({ id: "account-failover-agent-1-turn-1", data: expect.objectContaining({ state: "offered", from: "Work", fromId: work.id, toId: second.id }) })]);
      expect((await store.read()).bindings[0]).toMatchObject({ currentAccountId: work.id, launchToken: null });
    } finally { await dispose(); vi.unstubAllEnvs(); }
  });

  it("refuses a switch for an agent Paseo no longer has with a message written for the user", async () => {
    const { controller, account } = await fixture();
    const gone = { agents: { ref: () => ({ refresh: async () => null }) } } as unknown as PaseoApi;
    const refusal = controller.switcher(gone).prepare("gone", account.id);
    await expect(refusal).rejects.toThrow("Agent not found.");
    await expect(refusal).rejects.toBeInstanceOf(SwitchRefusal);
  });

  it("does not confirm a pending receipt while integration is disabled", async () => {
    const { controller, account } = await fixture();
    await controller.store.change(r => { r.integration.enabled = true; r.defaults.codex = account.id; });
    await controller.switcher(paseo).bindNewAgent("disabled-agent", "codex");
    const token = (await controller.store.read()).bindings[0].launchToken;
    await mkdir(join(controller.store.root, "receipts"), { recursive: true });
    await writeFile(join(controller.store.root, "receipts", "disabled-agent.json"), JSON.stringify({ accountId: account.id, launchToken: token }));
    await controller.store.change(r => { r.integration.enabled = false; });
    expect((await controller.snapshot(paseo)).bindings[0].currentAccountId).toBeNull();
  });
});

describe("default account authentication", () => {
  it("retains a verified identity on temporary credential-access failure and recovers on the next check", async () => {
    const { controller, account } = await fixture();
    const ready = await controller.checkAccount(account.id);
    mocks.usage.invalidate.mockClear();
    mocks.probeAccount.mockResolvedValueOnce({ identityKey: null, email: null, plan: null, authStatus: "error" });
    const unavailable = await controller.checkAccount(account.id);
    expect(unavailable).toMatchObject({ identityKey: ready.identityKey, email: ready.email, plan: ready.plan, generation: ready.generation, authStatus: "error" });
    expect(mocks.usage.invalidate).not.toHaveBeenCalled();
    expect(await controller.checkAccount(account.id)).toMatchObject({ identityKey: ready.identityKey, generation: ready.generation, authStatus: "ready" });
  });
  it("requires a ready official auth probe before persisting a new default", async () => {
    const { controller, account } = await fixture();
    mocks.probeAccount.mockResolvedValueOnce({ identityKey: null, email: null, plan: null, authStatus: "needs_auth" });
    await expect(controller.setDefault("codex", account.id)).rejects.toThrow(/Sign in|authentication/);
    expect((await controller.store.read()).defaults.codex).toBeNull();
    await controller.setDefault("codex", account.id);
    expect((await controller.store.read()).defaults.codex).toBe(account.id);
  });
});

describe("owned login artifact removal", () => {
  it("refuses redirected cleanup parents before deleting credentials or unrelated files", async () => {
    const { controller, account } = await fixture();
    const unrelated = join(controller.store.root, "unrelated"); await mkdir(unrelated);
    await mkdir(join(unrelated, account.id)); await writeFile(join(unrelated, account.id, "keep"), "preserve");
    await symlink(unrelated, join(controller.store.root, "login"));
    await expect(controller.remove(account.id)).rejects.toThrow(/redirected/);
    expect(mocks.removeAccountCredentials).not.toHaveBeenCalled();
    expect(accountFrom(await controller.store.read(), account.id).id).toBe(account.id);
    await expect(access(join(unrelated, account.id, "keep"))).resolves.toBeUndefined();
  });

  it("removes this account's login directory and receipt while preserving sibling and symlink targets", async () => {
    const { controller, account } = await fixture();
    const directory = join(controller.store.root, "login", account.id), sibling = join(controller.store.root, "login", "other-account");
    await mkdir(directory, { recursive: true }); await mkdir(sibling, { recursive: true });
    await writeFile(join(sibling, "keep"), "preserve"); await symlink(sibling, join(directory, "shared"));
    await loginReceipt(controller.store.root, account.id, "completed"); await loginReceipt(controller.store.root, "other-account", "keep");
    await controller.remove(account.id);
    await expect(access(directory)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(join(controller.store.root, "logins", `${account.id}.json`))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(join(sibling, "keep"))).resolves.toBeUndefined();
    await expect(access(join(controller.store.root, "logins", "other-account.json"))).resolves.toBeUndefined();
  });
});

describe("live integration reconciliation", () => {
  it("rechecks actual provider ownership on each action while caching expensive discovery", async () => {
    const { controller } = await fixture();
    await controller.ensureRuntime(paseo); await controller.ensureRuntime(paseo);
    expect(mocks.prepareRuntime).toHaveBeenCalledExactlyOnceWith(paseo, controller.store);
    expect(mocks.reconcileIntegration).toHaveBeenCalledTimes(2);
  });

  it("blocks apply before its auth probe when commands have drifted since discovery", async () => {
    const { controller, account } = await fixture(); await controller.ensureRuntime(paseo);
    await controller.store.change(r => { r.integration.enabled = true; });
    await controller.store.prepare("drift-agent", "codex", account.id);
    mocks.reconcileIntegration.mockImplementationOnce(async () => {
      await controller.store.change(r => { r.integration = { ...r.integration, enabled: false, error: "Provider ownership changed" }; });
    });
    await expect(controller.switcher(paseo).apply("drift-agent")).rejects.toThrow(/integration/i);
    expect(mocks.probeAccount).not.toHaveBeenCalled();
    expect((await controller.store.read()).bindings[0].launchToken).toBeNull();
  });

  it("rechecks ownership immediately before reload when drift occurs during the auth probe", async () => {
    const { controller, account } = await fixture();
    await controller.store.change(r => { r.integration.enabled = true; });
    await controller.store.prepare("late-drift-agent", "codex", account.id);
    let drifted = false;
    mocks.probeAccount.mockImplementationOnce(async () => { drifted = true; return { identityKey: "fixture-account", email: null, plan: "plus", authStatus: "ready" }; });
    mocks.reconcileIntegration.mockImplementation(async () => {
      if (!drifted) return;
      await controller.store.change(r => {
        r.integration = { ...r.integration, enabled: false, error: "Provider ownership changed" };
        for (const binding of r.bindings) { binding.launchToken = null; binding.currentAccountId = null; binding.status = "error"; }
      });
    });
    await expect(controller.switcher(paseo).apply("late-drift-agent")).rejects.toThrow(/integration/i);
    expect(mocks.reconcileIntegration).toHaveBeenCalledTimes(2);
    expect((await controller.store.read()).bindings[0]).toMatchObject({ currentAccountId: null, launchToken: null, status: "error" });
  });
});

describe("native reload", () => {
  // A Paseo terminal names the app's CLI in PASEO_CLI; each test here chooses the CLI itself.
  beforeEach(() => { vi.stubEnv("PASEO_CLI", undefined); });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  async function lazyFixture(agentId: string) {
    const home = await newRoot(), controller = await start(join(home, "account-switcher"));
    await writeFile(join(home, "config.json"), JSON.stringify({ daemon: { listen: "0.0.0.0:6767" } }));
    const account = await controller.store.add("codex", "Managed"); await mkdir(account.home, { recursive: true });
    await controller.store.change(r => { r.integration.enabled = true; });
    await controller.store.prepare(agentId, "codex", account.id);
    // Paseo 0.11 returns from reload before the CLI exists; only first use spawns the launcher.
    const commands = vi.fn(async () => {
      const binding = (await controller.store.read()).bindings[0];
      await mkdir(join(controller.store.root, "receipts"), { recursive: true });
      await writeFile(join(controller.store.root, "receipts", `${agentId}.json`), JSON.stringify({ accountId: binding.launchAccountId, launchToken: binding.launchToken }));
      return { commands: [] };
    });
    const lazy = { agents: { ref: () => ({ refresh: async () => ({ agent: { provider: "codex", status: "idle", activeTurn: null, pendingPermissions: [], archivedAt: null } }), commands }) } } as unknown as PaseoApi;
    return { controller, account, commands, lazy };
  }

  it("starts a lazily launched provider CLI so the switch can confirm its receipt", async () => {
    const { controller, account, commands, lazy } = await lazyFixture("lazy-agent");
    await expect(controller.switcher(lazy).apply("lazy-agent")).resolves.toMatchObject({ currentAccountId: account.id, status: "ready" });
    expect(mocks.execFile).toHaveBeenCalledWith("paseo", ["agent", "reload", "lazy-agent", "--json", "--host", "127.0.0.1:6767"], expect.anything(), expect.any(Function));
    expect(commands).toHaveBeenCalledTimes(1);
  });

  it("reloads with the daemon's own CLI and without the runtime switches of the plugin's process", async () => {
    // An older desktop install linked `paseo` to the app executable, which ELECTRON_RUN_AS_NODE turns into plain Node.
    const cli = "/Applications/Paseo.app/Contents/Resources/bin/paseo";
    vi.stubEnv("PASEO_CLI", cli); vi.stubEnv("ELECTRON_RUN_AS_NODE", "1"); vi.stubEnv("PASEO_NODE_ENV", "production");
    const { controller, account, lazy } = await lazyFixture("cli-agent");
    await expect(controller.switcher(lazy).apply("cli-agent")).resolves.toMatchObject({ currentAccountId: account.id, status: "ready" });
    expect(mocks.execFile).toHaveBeenCalledWith(cli, ["agent", "reload", "cli-agent", "--json", "--host", "127.0.0.1:6767"], expect.anything(), expect.any(Function));
    const { env } = mocks.execFile.mock.calls.find(call => call[0] === cli)![2] as { env: NodeJS.ProcessEnv };
    expect(env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
    expect(env).not.toHaveProperty("PASEO_NODE_ENV");
    expect(env).toMatchObject({ PATH: process.env.PATH, PASEO_CLI: cli });
  });

  it.each(["ENOENT", "EACCES"])("falls back to PATH when the CLI in PASEO_CLI cannot start (%s)", async code => {
    // A daemon started from the app's terminal inherits the variable and can outlive the app it names.
    const stale = "/Applications/Moved.app/Contents/Resources/bin/paseo";
    vi.stubEnv("PASEO_CLI", stale);
    mocks.execFile.mockImplementationOnce((...args: unknown[]) => {
      (args.at(-1) as (error: Error) => void)(Object.assign(new Error(`spawn ${code}`), { code, stderr: "" }));
    });
    const { controller, account, lazy } = await lazyFixture("stale-agent");
    await expect(controller.switcher(lazy).apply("stale-agent")).resolves.toMatchObject({ currentAccountId: account.id, status: "ready" });
    expect(mocks.execFile.mock.calls.map(call => call[0])).toEqual([stale, "paseo"]);
  });

  it("runs no second CLI after the one in PASEO_CLI ran and failed", async () => {
    const cli = "/Applications/Paseo.app/Contents/Resources/bin/paseo";
    vi.stubEnv("PASEO_CLI", cli);
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.execFile.mockImplementation((...args: unknown[]) => {
      (args.at(-1) as (error: Error) => void)(Object.assign(new Error("Command failed"), { code: 1, signal: null, stderr: "refused" }));
    });
    const { controller, lazy } = await lazyFixture("refused-agent");
    await expect(controller.switcher(lazy).apply("refused-agent")).rejects.toThrow(/^The native agent reload failed\./);
    expect(new Set(mocks.execFile.mock.calls.map(call => call[0]))).toEqual(new Set([cli]));
  });

  it("reloads through the SDK on a host that has it, and starts no CLI", async () => {
    vi.stubEnv("PASEO_CLI", "/nowhere/paseo");
    const { controller, account, commands, lazy } = await lazyFixture("sdk-agent");
    const reload = vi.fn(async () => null);
    const handle = lazy.agents.ref("sdk-agent");
    const withSdk = { agents: { ref: () => ({ ...handle, reload }) } } as unknown as PaseoApi;
    await expect(controller.switcher(withSdk).apply("sdk-agent")).resolves.toMatchObject({ currentAccountId: account.id, status: "ready" });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(commands).toHaveBeenCalledTimes(1);
    expect(mocks.execFile.mock.calls.filter(call => (call[1] as string[]).includes("reload"))).toEqual([]);
  });
  it("keeps the cause of an SDK reload's failure in the plugin log and tries no CLI after it", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { controller, lazy } = await lazyFixture("sdk-broken");
    const handle = lazy.agents.ref("sdk-broken");
    const withSdk = { agents: { ref: () => ({ ...handle, reload: async () => { throw new Error("session at /private/path\nwould not open"); } }) } } as unknown as PaseoApi;
    await expect(controller.switcher(withSdk).apply("sdk-broken")).rejects.toThrow(/^The native agent reload failed\. Check the agent status and try again\.$/);
    expect(log).toHaveBeenCalledWith("Native reload of agent sdk-broken failed: session at /private/path would not open");
    expect(mocks.execFile.mock.calls.filter(call => (call[1] as string[]).includes("reload"))).toEqual([]);
  });
  it("keeps the cause of a failed reload in the plugin log and out of the chat", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.execFile.mockImplementationOnce((...args: unknown[]) => {
      const stderr = "node:internal/modules/cjs/loader:1575\n  throw err;\n  ^\n\n\u001b[31mError: Cannot find module '/agent'\u001b[39m\n";
      (args.at(-1) as (error: Error) => void)(Object.assign(new Error("Command failed"), { code: 1, signal: null, stderr }));
    });
    const { controller, lazy } = await lazyFixture("broken-agent");
    await expect(controller.switcher(lazy).apply("broken-agent")).rejects.toThrow(/^The native agent reload failed\. Check the agent status and try again\.$/);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/broken-agent with paseo failed \(code 1\): .* Error: Cannot find module '\/agent'$/));
  });
});

it("checks a signed-out managed Claude account for CLI renewal without moving bound agents",async()=>{
 const controller=await start();
 const account=await controller.store.add("claude","Work");
 await controller.store.prepare("archived","claude",account.id);
 await controller.store.change(r=>{r.commands.claude=["fixture-cli"];r.bindings[0].currentAccountId=account.id;});
 const before=await controller.store.read();
 expect((await controller.store.snapshot()).accounts.find(a=>a.id===account.id)?.boundSignIn).toBe("confirm");
 mocks.renewExpiredClaudeToken.mockResolvedValue(true);
 const checked=await controller.finishLogin(account.id);
 expect(mocks.renewExpiredClaudeToken).toHaveBeenCalledOnce();
 expect(mocks.renewExpiredClaudeToken.mock.invocationCallOrder[0]).toBeLessThan(mocks.probeAccount.mock.invocationCallOrder[0]);
 expect(checked.authStatus).toBe("ready");
 expect((await controller.store.read()).bindings).toEqual(before.bindings);
});
