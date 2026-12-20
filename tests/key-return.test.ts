import { afterEach, describe, expect, it, vi } from "vitest";
import type { UsageSnapshot } from "../shared/contracts";
import type { PaseoApi } from "../server/paseo-api";
import { RegistrySchema, type Registry, type StoredAccount, type StoredBinding } from "../server/store";
import { SwitchRefusal } from "../server/switching";
import { KeyReturn } from "../server/key-return";

const NOW = Date.parse("2026-12-09T00:00:00.000Z");
const FUTURE = "2026-12-09T05:00:00.000Z";
const paseo = {} as PaseoApi;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function account(overrides: Partial<StoredAccount> & Pick<StoredAccount, "id" | "label">): StoredAccount {
  return {
    provider: "claude",
    kind: "subscription",
    source: "managed",
    home: `/profiles/${overrides.id}`,
    email: null,
    plan: "max",
    authStatus: "ready",
    createdAt: "2026-12-01T00:00:00.000Z",
    identityKey: `id-${overrides.id}`,
    generation: 1,
    loginToken: null,
    models: null,
    ...overrides,
  };
}

function binding(overrides: Partial<StoredBinding> & Pick<StoredBinding, "agentId">): StoredBinding {
  return {
    provider: "claude",
    currentAccountId: "k",
    pendingAccountId: null,
    launchAccountId: "k",
    launchToken: null,
    status: "ready",
    error: null,
    registrationObserved: true,
    returnTo: "a",
    ...overrides,
  };
}

function okSnapshot(accountId: string, usedPercent = 20, extra: Partial<UsageSnapshot> = {}): UsageSnapshot {
  return {
    accountId,
    provider: "claude",
    status: "ok",
    plan: "max",
    windows: [{ id: "five_hour", label: "5 hours", scope: "account", usedPercent, windowDurationMins: 300, resetsAt: FUTURE }],
    models: null,
    usageAllowed: true,
    fetchedAt: "2026-12-09T00:00:00.000Z",
    checkedAt: "2026-12-09T00:00:00.000Z",
    nextRetryAt: null,
    error: null,
    ...extra,
  };
}

function baseRegistry(): Registry {
  return RegistrySchema.parse({
    version: 1,
    accounts: [
      account({ id: "a", label: "Work" }),
      account({ id: "b", label: "Personal" }),
      account({ id: "k", label: "Backup", kind: "apiKey", plan: "API key", keyHint: "…FAKE", identityKey: "apikey:0123456789abcdef" }),
    ],
    bindings: [binding({ agentId: "agent-1" })],
    defaults: { claude: "a", codex: null },
    fallback: { claude: true, codex: true },
    autoFailover: { claude: false, codex: false },
    keyFallback: { claude: true, codex: false },
    sourceHomes: { claude: "/source/claude", codex: "/source/codex" },
    sourceEnvironment: { claude: {}, codex: {} },
    commands: { claude: ["claude"], codex: null },
    originalCommands: { claude: ["claude"], codex: null },
    available: { claude: true, codex: false },
    integration: { enabled: true, error: null, providers: ["claude"] },
  });
}

function setup(overrides: { registry?: Registry; snapshots?: UsageSnapshot[] } = {}) {
  const registry = overrides.registry ?? baseRegistry();
  const snapshots = overrides.snapshots ?? [okSnapshot("a", 20)];
  const read = vi.fn(async () => registry);
  const usage = vi.fn(async () => snapshots);
  const current = vi.fn<(...args: [PaseoApi, string, StoredBinding["provider"], Registry]) => Promise<string | null>>(
    async (_paseo, agentId, provider, state) => state.bindings.find(b => b.agentId === agentId && b.provider === provider)?.currentAccountId ?? null,
  );
  const model = vi.fn<(...args: [PaseoApi, string]) => Promise<string | null>>(async () => null);
  const switchTo = vi.fn<(...args: [PaseoApi, string, string, Pick<StoredBinding, "status" | "currentAccountId" | "launchAccountId" | "pendingAccountId" | "returnTo">]) => Promise<void>>(async () => {});
  const note = vi.fn(async () => {});
  const keyReturn = new KeyReturn({ read, usage, current, model, switchTo, note, now: () => NOW });
  return { registry, snapshots, read, usage, current, model, switchTo, note, keyReturn };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("KeyReturn", () => {
  it("moves an agent from a key back to the subscription it left once a reading shows room", async () => {
    const { keyReturn, switchTo, note } = setup();
    await keyReturn.check(paseo);
    expect(switchTo).toHaveBeenCalledWith(paseo, "agent-1", "a", {
      status: "ready",
      currentAccountId: "k",
      launchAccountId: "k",
      pendingAccountId: null,
      returnTo: "a",
    });
    expect(note).toHaveBeenCalledWith(paseo, "agent-1", { kind: "returned", from: "Backup", to: "Work", reason: null });
  });

  it("leaves alone agents on a key the user chose, on a subscription, switching, with a pending choice, or whose launch is unconfirmed", async () => {
    const { registry, keyReturn, switchTo, note } = setup();
    registry.bindings = [
      binding({ agentId: "agent-1", returnTo: null }),
      binding({ agentId: "agent-2", currentAccountId: "a", returnTo: "a" }),
      binding({ agentId: "agent-3", returnTo: "a", status: "switching" }),
      binding({ agentId: "agent-4", currentAccountId: null, launchAccountId: "k", returnTo: "a" }),
      binding({ agentId: "agent-5", pendingAccountId: "b", returnTo: "a" }),
    ];
    await keyReturn.check(paseo);
    expect(switchTo).not.toHaveBeenCalled();
    expect(note).not.toHaveBeenCalled();
  });

  it("returns an unconfirmed key binding once current() confirms the launch", async () => {
    const { registry, keyReturn, current, switchTo, note } = setup();
    registry.bindings = [binding({ agentId: "agent-1", currentAccountId: null, launchAccountId: "k", returnTo: "a" })];
    current.mockImplementationOnce(async (_paseo, agentId) => {
      const target = registry.bindings.find(b => b.agentId === agentId);
      if (target) target.currentAccountId = "k";
      return "k";
    });
    await keyReturn.check(paseo);
    expect(current).toHaveBeenCalledWith(paseo, "agent-1", "claude", registry);
    expect(switchTo).toHaveBeenCalledWith(paseo, "agent-1", "a", { status: "ready", currentAccountId: "k", launchAccountId: "k", pendingAccountId: null, returnTo: "a" });
    expect(note).toHaveBeenCalledWith(paseo, "agent-1", { kind: "returned", from: "Backup", to: "Work", reason: null });
  });

  it("skips an unconfirmed key binding when current() returns null", async () => {
    const { registry, keyReturn, current, switchTo, note } = setup();
    registry.bindings = [binding({ agentId: "agent-1", currentAccountId: null, launchAccountId: "k", returnTo: "a" })];
    current.mockResolvedValueOnce(null);
    await keyReturn.check(paseo);
    expect(current).toHaveBeenCalledWith(paseo, "agent-1", "claude", registry);
    expect(switchTo).not.toHaveBeenCalled();
    expect(note).not.toHaveBeenCalled();
  });

  it("returns a rolled-back key binding left in status error with returnTo intact", async () => {
    const { registry, keyReturn, switchTo, note } = setup();
    registry.bindings = [binding({ agentId: "agent-1", status: "error", currentAccountId: "k", launchAccountId: "k", pendingAccountId: "a", returnTo: "a", error: "The account switch failed. The previous account was restored." })];
    await keyReturn.check(paseo);
    expect(switchTo).toHaveBeenCalledWith(paseo, "agent-1", "a", { status: "error", currentAccountId: "k", launchAccountId: "k", pendingAccountId: "a", returnTo: "a" });
    expect(note).toHaveBeenCalledWith(paseo, "agent-1", { kind: "returned", from: "Backup", to: "Work", reason: null });
  });

  it("leaves agents alone when integration is off or does not include the provider", async () => {
    const off = setup();
    off.registry.integration.enabled = false;
    await off.keyReturn.check(paseo);
    expect(off.switchTo).not.toHaveBeenCalled();

    const otherProvider = setup();
    otherProvider.registry.integration.providers = ["codex"];
    await otherProvider.keyReturn.check(paseo);
    expect(otherProvider.switchTo).not.toHaveBeenCalled();
  });

  it("limits a check to the given agentId when specified", async () => {
    const { registry, keyReturn, switchTo } = setup();
    registry.bindings = [binding({ agentId: "agent-1" }), binding({ agentId: "agent-2" })];
    await keyReturn.check(paseo, "agent-1");
    expect(switchTo).toHaveBeenCalledTimes(1);
    expect(switchTo).toHaveBeenCalledWith(paseo, "agent-1", "a", { status: "ready", currentAccountId: "k", launchAccountId: "k", pendingAccountId: null, returnTo: "a" });
  });

  it("skips when no subscription has a usable reading with room", async () => {
    const exhausted = setup({ snapshots: [okSnapshot("a", 100)] });
    await exhausted.keyReturn.check(paseo);
    expect(exhausted.switchTo).not.toHaveBeenCalled();

    const unavailable = setup({ snapshots: [{ ...okSnapshot("a", 0), status: "unavailable" }] });
    await unavailable.keyReturn.check(paseo);
    expect(unavailable.switchTo).not.toHaveBeenCalled();
  });

  it("runs one return per agent at a time", async () => {
    const { keyReturn, switchTo } = setup();
    const gate = deferred();
    switchTo.mockReturnValueOnce(gate.promise);
    const first = keyReturn.check(paseo, "agent-1");
    const second = keyReturn.check(paseo);
    gate.resolve();
    await Promise.all([first, second]);
    expect(switchTo).toHaveBeenCalledTimes(1);
  });

  it("handles a different agent concurrently while one agent's switchTo is still running", async () => {
    const { registry, keyReturn, switchTo, note } = setup();
    registry.bindings = [binding({ agentId: "agent-1" }), binding({ agentId: "agent-2" })];
    const gate = deferred();
    switchTo.mockImplementationOnce(async () => gate.promise);
    const first = keyReturn.check(paseo, "agent-1");
    await vi.waitFor(() => expect(switchTo).toHaveBeenCalledWith(paseo, "agent-1", "a", { status: "ready", currentAccountId: "k", launchAccountId: "k", pendingAccountId: null, returnTo: "a" }));
    await keyReturn.check(paseo);
    expect(switchTo).toHaveBeenCalledTimes(2);
    expect(switchTo).toHaveBeenLastCalledWith(paseo, "agent-2", "a", { status: "ready", currentAccountId: "k", launchAccountId: "k", pendingAccountId: null, returnTo: "a" });
    expect(note).toHaveBeenCalledTimes(1);
    expect(note).toHaveBeenCalledWith(paseo, "agent-2", { kind: "returned", from: "Backup", to: "Work", reason: null });
    gate.resolve();
    await first;
    expect(note).toHaveBeenCalledTimes(2);
  });

  it("tries again on the next trigger after a refusal and logs one console.log line", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { keyReturn, switchTo, note } = setup();
    switchTo.mockRejectedValueOnce(new SwitchRefusal("Wait for the agent to finish its response."));
    await keyReturn.check(paseo);
    expect(note).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain("agent-1");
    expect(log.mock.calls[0]?.[0]).toContain("Wait for the agent to finish its response.");
    expect(String(log.mock.calls[0]?.[0])).not.toContain("\n");
    await keyReturn.check(paseo);
    expect(switchTo).toHaveBeenCalledTimes(2);
    expect(note).toHaveBeenCalledTimes(1);
  });

  it("logs unexpected errors with agent ID and message only, skips the note, and releases the claim", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { keyReturn, switchTo, note } = setup();
    const failure = new Error("reload timed out");
    failure.stack = "Error: reload timed out\n    at /Users/private/secret/file.ts:42:1";
    switchTo.mockRejectedValueOnce(failure);
    await keyReturn.check(paseo);
    expect(note).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalledTimes(1);
    expect(err.mock.calls[0]).toHaveLength(1);
    const logged = String(err.mock.calls[0]?.[0]);
    expect(logged).toContain("agent-1");
    expect(logged).toContain("reload timed out");
    expect(logged).not.toContain("/Users/private/secret/file.ts");
    await keyReturn.check(paseo);
    expect(switchTo).toHaveBeenCalledTimes(1);
  });

  it("backs off an agent for 10 minutes after an unexpected failure, but not after a refusal", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    let clock = NOW;
    const registry = baseRegistry(), snapshots = [okSnapshot("a", 20)];
    const switchTo = vi.fn<(...args: [PaseoApi, string, string, Pick<StoredBinding, "status" | "currentAccountId" | "launchAccountId" | "pendingAccountId" | "returnTo">]) => Promise<void>>(async () => {});
    const keyReturn = new KeyReturn({
      read: async () => registry, usage: async () => snapshots, current: async () => "k", model: async () => null,
      switchTo, note: async () => {}, now: () => clock,
    });
    switchTo.mockRejectedValueOnce(new SwitchRefusal("busy"));
    await keyReturn.check(paseo);
    await keyReturn.check(paseo);
    expect(switchTo).toHaveBeenCalledTimes(2);
    switchTo.mockClear();
    switchTo.mockRejectedValueOnce(new Error("reload timed out"));
    await keyReturn.check(paseo);
    await keyReturn.check(paseo);
    clock += 9 * 60_000;
    await keyReturn.check(paseo, "agent-1");
    expect(switchTo).toHaveBeenCalledTimes(1);
    clock += 61_000;
    await keyReturn.check(paseo);
    expect(switchTo).toHaveBeenCalledTimes(2);
  });

  it("reads usage once per check, skips a candidate whose model lookup throws, and still returns others", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { registry, keyReturn, usage, model, switchTo, note } = setup({
      snapshots: [
        okSnapshot("a", 20, { models: ["claude-sonnet-4-6"] }),
        okSnapshot("b", 30, { models: ["claude-opus-4-6", "claude-sonnet-4-6"] }),
      ],
    });
    registry.bindings = [binding({ agentId: "agent-1" }), binding({ agentId: "agent-2" })];
    model.mockImplementation(async (_paseo, id) => {
      if (id === "agent-1") throw new Error("agent refresh failed");
      return "claude-opus-4-6";
    });
    await keyReturn.check(paseo);
    expect(usage).toHaveBeenCalledTimes(1);
    expect(switchTo).toHaveBeenCalledTimes(1);
    expect(switchTo).toHaveBeenCalledWith(paseo, "agent-2", "b", { status: "ready", currentAccountId: "k", launchAccountId: "k", pendingAccountId: null, returnTo: "a" });
    expect(note).toHaveBeenCalledTimes(1);
    expect(note).toHaveBeenCalledWith(paseo, "agent-2", { kind: "returned", from: "Backup", to: "Personal", reason: null });
    expect(err).toHaveBeenCalledTimes(1);
    expect(String(err.mock.calls[0]?.[0])).toContain("agent-1");
  });

  it("uses the current key's model list to avoid returning to a subscription that lacks the agent's model", async () => {
    const { registry, keyReturn, model, switchTo } = setup({
      snapshots: [okSnapshot("a", 20, { models: ["m-1"] })],
    });
    registry.accounts.find(a => a.id === "k")!.models = ["m-x"];
    model.mockResolvedValue("m-x");
    await keyReturn.check(paseo);
    expect(switchTo).not.toHaveBeenCalled();
  });

  it("skips switchTo when the binding changes before switching", async () => {
    const clearedReturnTo = setup();
    clearedReturnTo.read
      .mockResolvedValueOnce(clearedReturnTo.registry)
      .mockResolvedValueOnce({ ...clearedReturnTo.registry, bindings: [binding({ agentId: "agent-1", returnTo: null })] });
    await clearedReturnTo.keyReturn.check(paseo);
    expect(clearedReturnTo.switchTo).not.toHaveBeenCalled();
    expect(clearedReturnTo.note).not.toHaveBeenCalled();

    const movedAccount = setup();
    movedAccount.read
      .mockResolvedValueOnce(movedAccount.registry)
      .mockResolvedValueOnce({ ...movedAccount.registry, bindings: [binding({ agentId: "agent-1", currentAccountId: "b", returnTo: "a" })] });
    await movedAccount.keyReturn.check(paseo);
    expect(movedAccount.switchTo).not.toHaveBeenCalled();
    expect(movedAccount.note).not.toHaveBeenCalled();

    const startedSwitching = setup();
    startedSwitching.read
      .mockResolvedValueOnce(startedSwitching.registry)
      .mockResolvedValueOnce({ ...startedSwitching.registry, bindings: [binding({ agentId: "agent-1", status: "switching" })] });
    await startedSwitching.keyReturn.check(paseo);
    expect(startedSwitching.switchTo).not.toHaveBeenCalled();
    expect(startedSwitching.note).not.toHaveBeenCalled();

    const preparedManualChoice = setup();
    preparedManualChoice.read
      .mockResolvedValueOnce(preparedManualChoice.registry)
      .mockResolvedValueOnce(preparedManualChoice.registry)
      .mockResolvedValueOnce({ ...preparedManualChoice.registry, bindings: [binding({ agentId: "agent-1", pendingAccountId: "b" })] });
    await preparedManualChoice.keyReturn.check(paseo);
    expect(preparedManualChoice.switchTo).not.toHaveBeenCalled();
    expect(preparedManualChoice.note).not.toHaveBeenCalled();

    const changedLaunch = setup();
    changedLaunch.read
      .mockResolvedValueOnce(changedLaunch.registry)
      .mockResolvedValueOnce(changedLaunch.registry)
      .mockResolvedValueOnce({ ...changedLaunch.registry, bindings: [binding({ agentId: "agent-1", launchAccountId: "b" })] });
    await changedLaunch.keyReturn.check(paseo);
    expect(changedLaunch.switchTo).not.toHaveBeenCalled();
    expect(changedLaunch.note).not.toHaveBeenCalled();
  });

  it("logs without paths, skips, and releases the claim when re-reading the binding fails", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { registry, keyReturn, read, switchTo, note } = setup();
    const failure = new Error("registry unreadable");
    failure.stack = "Error: registry unreadable\n    at /Users/private/secret/store.ts:12:3";
    read.mockResolvedValueOnce(registry).mockRejectedValueOnce(failure);
    await keyReturn.check(paseo);
    expect(switchTo).not.toHaveBeenCalled();
    expect(note).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalledTimes(1);
    expect(err.mock.calls[0]).toHaveLength(1);
    const logged = String(err.mock.calls[0]?.[0]);
    expect(logged).toContain("agent-1");
    expect(logged).toContain("registry unreadable");
    expect(logged).not.toContain("/Users/private/secret/store.ts");
    await keyReturn.check(paseo);
    expect(switchTo).toHaveBeenCalledTimes(1);
  });
});
