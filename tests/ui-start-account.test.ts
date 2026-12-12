import { afterEach, describe, expect, it, vi } from "vitest";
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
  ],
  defaults: { claude: null, codex: "one" }, bindings: [],
  fallback: { claude: true, codex: true }, autoFailover: { claude: false, codex: false },
  keyFallback: { claude: false, codex: false }, integration: { enabled: true, error: null },
  providers: { claude: { available: true, integrated: false }, codex: { available: true, integrated: true } },
};

describe("draft account options", () => {
  it("offers a reset and only eligible accounts of the selected provider, labeling paid keys", () => {
    const choices = startOptions(state, "codex", "");
    expect(choices.map(option => option.value)).toEqual(["", "one", "two"]);
    expect(choices[2].label).toContain("paid per token");
    expect(startOptions(state, "claude", "")).toHaveLength(1);
  });
  it("respects Always use the default and keeps a stale choice visible for reset", () => {
    const locked = { ...state, fallback: { ...state.fallback, codex: false } };
    expect(startOptions(locked, "codex", "").map(option => option.value)).toEqual(["", "one"]);
    expect(startOptions(locked, "codex", "two").at(-1)?.label).toMatch(/unavailable/);
  });
});

describe("desktop starting account placement", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("uses only the current draft's import row and restores the control when that row disappears", async () => {
    const { placeAccountControl } = await import("../client/web");
    class Box {
      style = { width: "", display: "", maxWidth: "" };
      parentElement: Box | null = null;
      firstElementChild: Box | null = null;
      appendChild(child: Box) { child.parentElement = this; }
      closest() { return slot; }
    }
    const home = new Box(), control = new Box(), target = new Box();
    home.firstElementChild = control;
    home.appendChild(control);
    const row = { matches: () => true, querySelector: () => ({parentElement: {parentElement: target}}) };
    const composer = { previousElementSibling: row as typeof row | null, parentElement: {} };
    let hidden = false;
    const slot = { closest: () => ({ parentElement: composer }), getAttribute: () => String(hidden) };
    let layout = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal("HTMLElement", Box);
    vi.stubGlobal("MutationObserver", class {
      constructor(update: () => void) { layout = update; }
      observe() {}
      disconnect = disconnect;
    });
    placeAccountControl(home, false, "gray", "black");
    expect(control.parentElement).toBe(home);
    const cleanup = placeAccountControl(home, true, "gray", "black");
    expect(control.parentElement).toBe(target);
    hidden = true; layout();
    expect(control.style.display).toBe("none");
    composer.previousElementSibling = null; layout();
    expect(control.parentElement).toBe(home);
    hidden = false; composer.previousElementSibling = row; layout();
    expect(control.parentElement).toBe(target);
    cleanup?.();
    expect(control.parentElement).toBe(home);
    expect(disconnect).toHaveBeenCalledOnce();
  });
});
