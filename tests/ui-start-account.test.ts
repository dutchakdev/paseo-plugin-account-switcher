import { describe, expect, it, vi } from "vitest";
import type { AccountState } from "../shared/contracts";
vi.mock("react-native", () => ({ Platform: { OS: "web" }, View: "View", Linking: {} }));
import { startOptions } from "../client/start-account";

const ready = { provider: "codex", authStatus: "ready", kind: "subscription", source: "managed",
  createdAt: "2026-01-01", email: null, plan: null } as const;
const state: AccountState = {
  accounts: [
    { ...ready, id: "one", label: "Work" },
    { ...ready, id: "two", label: "Key", kind: "apiKey" },
    { ...ready, id: "three", label: "Pending", authStatus: "needs_auth" },
    { ...ready, id: "four", label: "Team", provider: "claude" },
    { ...ready, id: "five", label: "Cursor Work", provider: "cursor" },
    { ...ready, id: "six", label: "Cursor Personal", provider: "cursor" },
  ],
  defaults: { claude: null, codex: "one", cursor: "five" }, bindings: [],
  fallback: { claude: true, codex: true }, autoFailover: { claude: false, codex: false },
  keyFallback: { claude: false, codex: false }, integration: { enabled: true, error: null },
  providers: { claude: { available: true, integrated: false }, codex: { available: true, integrated: true }, cursor: { available: true, integrated: true } },
};

describe("draft account options", () => {
  it("offers a reset and only eligible accounts of the selected provider, labeling paid keys", () => {
    const choices = startOptions(state, "codex", "");
    expect(choices.map(option => option.value)).toEqual(["", "one", "two"]);
    expect(choices[2].label).toContain("paid per token");
    expect(startOptions(state, "claude", "")).toHaveLength(1);
    expect(startOptions(state, "cursor", "").map(option => option.value)).toEqual(["", "five", "six"]);
  });
  it("respects Always use the default and keeps a stale choice visible for reset", () => {
    const locked = { ...state, fallback: { ...state.fallback, codex: false } };
    expect(startOptions(locked, "codex", "").map(option => option.value)).toEqual(["", "one"]);
    expect(startOptions(locked, "codex", "two").at(-1)?.label).toMatch(/unavailable/);
  });
});
