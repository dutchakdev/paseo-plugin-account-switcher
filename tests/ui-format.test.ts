import { describe, expect, it } from "vitest";
import { accountStatus, PAID_SHORT, switcherDetail, currentAccount, currentAccountName, idleForSwitch, isKey, PAID_TAG, percent, quotaLevel, remainingPercent, resetCountdown, agentModel, SPEND_LIMITS, switcherCandidates, switchRisk, usageSummary } from "../client/format";
import type { Account, AccountState, UsageSnapshot } from "../shared/contracts";

describe("quota presentation", () => {
  it("keeps a missing measurement distinct from unused quota", () => {
    expect(percent(null)).toBe("—");
    expect(remainingPercent(null)).toBeNull();
    expect(percent(0)).toBe("0%");
    expect(remainingPercent(0)).toBe(100);
  });
  it("does not invent refreshed quota when the reset timestamp passes", () => {
    const snapshot: UsageSnapshot = {
      accountId: "account", provider: "codex", status: "ok", plan: null,
      windows: [{ id: "primary", label: "5 hours", usedPercent: 99, windowDurationMins: 300, resetsAt: "2026-09-15T10:00:00Z" }],
      fetchedAt: "2026-09-15T09:00:00Z", checkedAt: "2026-09-15T09:00:00Z", nextRetryAt: null, error: null,
    };
    expect(usageSummary(snapshot, Date.parse("2026-09-15T10:01:00Z"))).toBe("1% left · stale");
    expect(resetCountdown(snapshot.windows[0].resetsAt, Date.parse("2026-09-15T10:01:00Z"))).toContain("waiting for new data");
  });
  it("marks the requested thresholds precisely", () => {
    expect([null, 0, 79.9, 80, 94.9, 95, 99.9, 100, 110].map(quotaLevel))
      .toEqual(["unknown", "normal", "normal", "warning", "warning", "critical", "critical", "exhausted", "exhausted"]);
    expect(remainingPercent(110)).toBe(0);
  });
  it("keeps null and invalid reset times unknown", () => {
    expect(resetCountdown(null)).toBe("Reset time unknown");
    expect(resetCountdown("bad-date")).toBe("Reset time unknown");
  });
});

describe("manual switch readiness", () => {
  it("allows idle or failed agents with no active turn or permission", () => {
    expect(idleForSwitch(null)).toBe(false);
    expect(idleForSwitch({ status: "idle", pendingPermissions: [] })).toBe(true);
    expect(idleForSwitch({ status: "idle", activeTurn: { turnId: "turn" }, pendingPermissions: [] })).toBe(false);
    expect(idleForSwitch({ status: "idle", pendingPermissions: [{}] })).toBe(false);
    expect(idleForSwitch({ status: "error", pendingPermissions: [] })).toBe(true);
    expect(idleForSwitch({ status: "error", activeTurn: {}, pendingPermissions: [] })).toBe(false);
    expect(idleForSwitch({ status: "error", pendingPermissions: [{}] })).toBe(false);
    expect(idleForSwitch({ status: "idle", archivedAt: "2026-12-02", pendingPermissions: [] })).toBe(false);
    for (const status of ["initializing", "running", "closed"]) {
      expect(idleForSwitch({ status, pendingPermissions: [] })).toBe(false);
    }
  });
  it("distinguishes an unbound system session from a failed switch with unknown actual identity", () => {
    const state: AccountState = {
      accounts: [{ id: "system-codex", provider: "codex", kind: "subscription", source: "system", label: "System Codex", authStatus: "ready", email: null, plan: null, createdAt: "2026-09-15" }],
      bindings: [], defaults: { claude: null, codex: null, cursor: null }, fallback: { claude: true, codex: true }, autoFailover: { claude: false, codex: false }, keyFallback: { claude: false, codex: false }, integration: { enabled: true, error: null }, providers: { claude: { available: true, integrated: true }, codex: { available: true, integrated: true }, cursor: { available: false, integrated: false } },
    };
    expect(currentAccount(state, "agent", "codex")?.id).toBe("system-codex");
    expect(currentAccountName(state, "agent", "codex")).toBe("System Codex");
    state.bindings.push({ agentId: "agent", provider: "codex", currentAccountId: null, pendingAccountId: "system-codex", status: "error", error: "Reload failed" });
    expect(currentAccount(state, "agent", "codex")).toBeUndefined();
    expect(currentAccountName(state, "agent", "codex")).toBe("Account not confirmed");
  });
});

describe("switch warnings", () => {
  // A free ChatGPT plan answers `model_not_found` for a model only paid plans offer.
  const free = { label: "Second", models: ["gpt-6-luna", "gpt-5.6-terra", "gpt-5.6-luna"] };
  it("warns when the target account's plan does not offer the agent's model", () => {
    expect(switchRisk(free, "gpt-6.1-sol")).toBe("Second's plan does not offer gpt-6.1-sol, so the next message would fail. After switching, choose one of its models: gpt-6-luna, gpt-5.6-terra, gpt-5.6-luna.");
    expect(switchRisk(free, "gpt-6-luna")).toBeNull();
  });
  it("stays silent when either side is unknown", () => {
    expect(switchRisk({ label: "Claude", models: null }, "opus")).toBeNull();
    expect(switchRisk({ label: "Claude" }, "opus")).toBeNull();
    expect(switchRisk(free, null)).toBeNull();
  });
  it("prefers the running model, then the configured one, then the provider suffix", () => {
    expect(agentModel({ provider: "codex/gpt-6-astra", model: "gpt-6-sol", runtimeInfo: { model: "gpt-6.1-sol" } })).toBe("gpt-6.1-sol");
    expect(agentModel({ provider: "codex/gpt-6-astra", model: "gpt-6-sol", runtimeInfo: { model: null } })).toBe("gpt-6-sol");
    expect(agentModel({ provider: "codex/gpt-6-astra", model: null })).toBe("gpt-6-astra");
    expect(agentModel({ provider: "codex", model: null })).toBeNull();
    expect(agentModel(null)).toBeNull();
  });
});

describe("API key presentation", () => {
  const key: Account = {
    id: "key-1", provider: "claude", kind: "apiKey", keyHint: "…a1b2", source: "managed", label: "Backup",
    email: null, plan: "API key", authStatus: "ready", createdAt: "2026-12-08", login: null,
  };

  it("exports the paid tag, kind guard and verified console spend-limit links", () => {
    expect(PAID_TAG).toBe("API key · paid per token");
    expect(isKey(key)).toBe(true);
    expect(isKey({ kind: "subscription", provider: "claude" })).toBe(false);
    expect(SPEND_LIMITS).toEqual({
      claude: { console: "Claude Console", url: "https://platform.claude.com/spending/spend-limits" },
      codex: { console: "OpenAI Platform", url: "https://platform.openai.com/settings/organization/limits" },
    });
  });

  it("describes a key's state in key terms", () => {
    expect(accountStatus({ ...key, authStatus: "ready" }, undefined)).toEqual({ text: "Key valid", tone: "success" });
    expect(accountStatus({ ...key, authStatus: "needs_auth" }, undefined)).toEqual({ text: "Key rejected", tone: "danger" });
    expect(accountStatus({ ...key, authStatus: "unknown" }, undefined)).toEqual({ text: "Key not verified", tone: "warning" });
    expect(accountStatus({ ...key, authStatus: "error" }, undefined)).toEqual({ text: "Key not verified", tone: "warning" });
  });

  it("orders switcher candidates with subscriptions first in registry order, then keys", () => {
    const state: AccountState = {
      accounts: [
        { id: "system-claude", provider: "claude", kind: "subscription", source: "system", label: "System Claude", email: null, plan: null, authStatus: "ready", createdAt: "2026-12-08", login: null },
        { ...key, id: "backup-key", keyHint: "…a1b2", label: "Backup" },
        { id: "system-codex", provider: "codex", kind: "subscription", source: "system", label: "System Codex", email: null, plan: null, authStatus: "ready", createdAt: "2026-12-08", login: null },
        { id: "work", provider: "claude", kind: "subscription", source: "managed", label: "Work", email: null, plan: null, authStatus: "ready", createdAt: "2026-12-08", login: null },
        { ...key, id: "codex-key", provider: "codex", keyHint: "…c3d4", label: "Codex Backup" },
      ],
      bindings: [], defaults: { claude: null, codex: null, cursor: null }, fallback: { claude: true, codex: true }, autoFailover: { claude: false, codex: false }, keyFallback: { claude: false, codex: false },
      integration: { enabled: true, error: null }, providers: { claude: { available: true, integrated: true }, codex: { available: true, integrated: true }, cursor: { available: false, integrated: false } },
    };
    expect(switcherCandidates(state, "claude").map((account) => account.id)).toEqual(["system-claude", "work", "backup-key"]);
    expect(switcherCandidates(state, "codex").map((account) => account.id)).toEqual(["system-codex", "codex-key"]);

    const withSecondKey: AccountState = {
      ...state,
      accounts: [
        { ...key, id: "first-key", keyHint: "…1111", label: "First" },
        ...state.accounts,
      ],
    };
    expect(switcherCandidates(withSecondKey, "claude").map((account) => account.id)).toEqual(["system-claude", "work", "first-key", "backup-key"]);
  });
});

describe("switcher candidate detail", () => {
  const key = { id: "k", provider: "claude", kind: "apiKey", source: "managed", label: "Backup", email: null, plan: null, authStatus: "ready", createdAt: "2026-11-06" } as never;
  it("shows a key as paid and never as usage", () => {
    expect(switcherDetail(key, undefined, true, 0)).toBe(PAID_TAG);
    expect(switcherDetail(key, undefined, true, 0)).toContain(PAID_SHORT);
    const snapshot = { accountId: "k", status: "ok", windows: [{ id: "w", label: "5-hour", usedPercent: 40, resetsAt: null, scope: "account", windowMinutes: 300 }] } as never;
    expect(switcherDetail(key, snapshot, true, 0)).toBe(PAID_TAG);
  });
});
