import { describe, expect, it } from "vitest";
import { keysAllowed, blocker, defaultBlocker, keysOpen, launchOrder, returnTarget, room } from "../server/selection";
import type { UsageSnapshot, UsageWindow } from "../shared/contracts";

const now = Date.parse("2026-10-27T12:00:00Z");
const later = "2026-10-27T15:00:00Z", earlier = "2026-10-27T11:00:00Z";
const window = (usedPercent: number | null, resetsAt: string | null = later, scope: UsageWindow["scope"] = "account"): UsageWindow =>
  ({ id: "w", label: "5 hours", usedPercent, windowDurationMins: 300, resetsAt, scope });
const snapshot = (accountId: string, windows: UsageWindow[], extra: Partial<UsageSnapshot> = {}): UsageSnapshot => ({
  accountId, provider: "codex", status: "ok", plan: null, windows,
  fetchedAt: earlier, checkedAt: earlier, nextRetryAt: null, error: null, ...extra,
});
const ready = (id: string) => ({ id, authStatus: "ready", loginToken: null });
const key = (id: string, models: string[] | null = null) => ({ id, authStatus: "ready", loginToken: null, kind: "apiKey" as const, models });

describe("what proves an account would fail a new agent", () => {
  it("treats a window used up until a future reset as exhausted", () => {
    expect(blocker(snapshot("a", [window(40), window(100)]), null, now)).toBe("exhausted");
    expect(blocker(snapshot("a", [window(100)], { status: "stale" }), null, now)).toBe("exhausted");
  });
  it("counts only limits that stop the whole account", () => {
    expect(blocker(snapshot("a", [window(100, later, "model")]), null, now)).toBeNull();
    expect(blocker(snapshot("a", [window(100, later, "spend")]), null, now)).toBeNull();
    // Readings cached before scopes existed carry none; they prove nothing until the next reading.
    expect(blocker(snapshot("a", [{ ...window(100), scope: undefined }]), null, now)).toBeNull();
    expect(room(snapshot("a", [window(100, later, "model"), window(30)]), now)).toBe(70);
  });
  it("needs a known future reset: within a window, use only grows until it resets", () => {
    expect(blocker(snapshot("a", [window(100, null)]), null, now)).toBeNull();
  });
  it("takes the provider's own verdict from a fresh reading only", () => {
    expect(blocker(snapshot("a", [window(10)], { usageAllowed: false }), null, now)).toBe("exhausted");
    expect(blocker(snapshot("a", [window(10)], { usageAllowed: false, status: "stale" }), null, now)).toBeNull();
    expect(blocker(snapshot("a", [window(10)], { usageAllowed: true }), null, now)).toBeNull();
  });
  it("does not call an account exhausted once the reset has passed or without data", () => {
    expect(blocker(snapshot("a", [window(100, earlier)]), null, now)).toBeNull();
    expect(blocker(snapshot("a", [window(null)]), null, now)).toBeNull();
    expect(blocker(undefined, "gpt-6.1-sol", now)).toBeNull();
  });
  // A free ChatGPT plan answers `model_not_found` for a model only paid plans offer.
  it("blocks a plan that does not offer the agent's model, only when both are known", () => {
    const free = snapshot("a", [window(0)], { models: ["gpt-6-luna", "gpt-5.6-terra", "gpt-5.6-luna"] });
    expect(blocker(free, "gpt-6.1-sol", now)).toBe("model");
    expect(blocker(free, "gpt-6-luna", now)).toBeNull();
    expect(blocker(free, null, now)).toBeNull();
    expect(blocker(snapshot("a", [window(0)], { models: null }), "gpt-6.1-sol", now)).toBeNull();
    // A plan can change; a stale list no longer proves what it offers.
    expect(blocker({ ...free, status: "stale" }, "gpt-6.1-sol", now)).toBeNull();
  });
  it("measures room by the tightest window still in effect", () => {
    expect(room(snapshot("a", [window(20), window(70)]), now)).toBe(30);
    expect(room(snapshot("a", [window(95, earlier), window(10)]), now)).toBe(90);
    expect(room(snapshot("a", [window(null)]), now)).toBeNull();
    expect(room(undefined, now)).toBeNull();
  });
});

describe("the order in which a new agent tries accounts", () => {
  const accounts = [ready("default"), ready("roomy"), ready("tight"), ready("unknown")];
  const usage = [
    snapshot("default", [window(10)]), snapshot("roomy", [window(15)]),
    snapshot("tight", [window(80)]), snapshot("unknown", [window(null)]),
  ];
  it("keeps the default first while nothing shows it would fail", () => {
    expect(launchOrder({ defaultId: "default", accounts, usage, model: null, now })[0]).toBe("default");
  });
  it("moves past an exhausted default to the account with the most room, then unknown ones, default last", () => {
    const out = [snapshot("default", [window(100)]), ...usage.slice(1)];
    expect(launchOrder({ defaultId: "default", accounts, usage: out, model: null, now })).toEqual(["roomy", "tight", "unknown", "default"]);
  });
  it("skips accounts whose plan lacks the agent's model", () => {
    const models = [snapshot("default", [window(0)], { models: ["gpt-6-luna"] }), snapshot("roomy", [window(0)], { models: ["gpt-6.1-sol"] })];
    expect(launchOrder({ defaultId: "default", accounts: accounts.slice(0, 2), usage: models, model: "gpt-6.1-sol", now })).toEqual(["roomy", "default"]);
  });
  it("ignores a model no account lists, such as an alias Paseo resolves later", () => {
    const models = [snapshot("default", [window(0)], { models: ["gpt-6-luna"] }), snapshot("roomy", [window(0)], { models: ["gpt-6.1-sol"] })];
    expect(launchOrder({ defaultId: "default", accounts: accounts.slice(0, 2), usage: models, model: "default", now })).toEqual(["default", "roomy"]);
  });
  it("offers only signed-in accounts without a sign-in in progress as replacements", () => {
    const pool = [ready("default"), { id: "signing-in", authStatus: "ready", loginToken: "t" }, { id: "signed-out", authStatus: "needs_auth", loginToken: null }, ready("spare")];
    expect(launchOrder({ defaultId: "default", accounts: pool, usage: [], model: null, now })).toEqual(["default", "spare"]);
  });
});

describe("API keys in the order", () => {
  it("leaves keys out while the opt-in is off or a subscription can take the agent", () => {
    expect(launchOrder({ defaultId: "a", accounts: [ready("a"), key("k")], usage: [snapshot("a", [window(100)])], model: null, now })).toEqual(["a"]);
    expect(launchOrder({ defaultId: "a", accounts: [ready("a"), ready("b"), key("k")], usage: [snapshot("a", [window(100)])], model: null, now, keys: true })).toEqual(["b", "a"]);
  });
  it("puts keys before a used-up default once every usable subscription ran out", () => {
    expect(launchOrder({ defaultId: "a", accounts: [ready("a"), ready("b"), key("k1"), key("k2")],
      usage: [snapshot("a", [window(100)]), snapshot("b", [window(100)])], model: null, now, keys: true })).toEqual(["k1", "k2", "a"]);
  });
  it("does not open keys for a subscription that is only signed out, signing in or unverified", () => {
    const out = { id: "b", authStatus: "needs_auth", loginToken: null };
    const signingIn = { id: "c", authStatus: "ready", loginToken: "t" };
    const unverified = { id: "d", authStatus: "unknown", loginToken: null };
    expect(keysOpen({ defaultId: "a", accounts: [ready("a"), key("k")], usage: [], model: null, now, keys: true })).toBe(false);
    expect(keysOpen({ defaultId: "b", accounts: [out, key("k")], usage: [], model: null, now, keys: true })).toBe(false);
    expect(keysOpen({ defaultId: "b", accounts: [out, signingIn, unverified, key("k")], usage: [snapshot("b", [window(100)]), snapshot("c", [window(100)]), snapshot("d", [window(100)])], model: null, now, keys: true })).toBe(false);
    expect(keysOpen({ defaultId: "a", accounts: [ready("a"), out, key("k")], usage: [snapshot("a", [window(100)])], model: null, now, keys: true })).toBe(true);
  });
  it("skips a key that does not list the agent's model, including a known empty list, when some account lists it", () => {
    expect(launchOrder({ defaultId: "a", accounts: [ready("a"), key("k1", ["m-1"]), key("k2", ["m-2"]), key("k-empty", [])],
      usage: [snapshot("a", [window(100)])], model: "m-2", now, keys: true })).toEqual(["k2", "a"]);
    expect(launchOrder({ defaultId: "a", accounts: [ready("a"), key("k-empty", [])],
      usage: [snapshot("a", [window(100)], { models: ["m-2"] })], model: "m-2", now, keys: true })).toEqual(["a"]);
    expect(launchOrder({ defaultId: "a", accounts: [ready("a"), key("k1", ["m-1"])],
      usage: [snapshot("a", [window(100)])], model: "alias", now, keys: true })).toEqual(["k1", "a"]);
  });
  it("admits ready and unverified (error) keys, skips rejected/unknown/signing-in keys, and accepts keys without a model list", () => {
    const errorKey = { id: "k-err", authStatus: "error", loginToken: null, kind: "apiKey" as const, models: ["m-2"] };
    const rejectedKey = { id: "k-rej", authStatus: "needs_auth", loginToken: null, kind: "apiKey" as const, models: ["m-2"] };
    const unknownKey = { id: "k-unk", authStatus: "unknown", loginToken: null, kind: "apiKey" as const, models: ["m-2"] };
    const loginKey = { id: "k-login", authStatus: "ready", loginToken: "tok", kind: "apiKey" as const, models: ["m-2"] };
    expect(launchOrder({ defaultId: "a", accounts: [ready("a"), errorKey, rejectedKey, unknownKey, loginKey, key("k-any", null), key("k-other", ["m-1"])],
      usage: [snapshot("a", [window(100)], { models: ["m-2"] })], model: "m-2", now, keys: true })).toEqual(["k-any", "k-err", "a"]);
  });
  it("tries verified keys before unverified ones, in registry order within each group", () => {
    const err1 = { id: "k-err1", authStatus: "error", loginToken: null, kind: "apiKey" as const, models: null };
    const err2 = { id: "k-err2", authStatus: "error", loginToken: null, kind: "apiKey" as const, models: null };
    expect(launchOrder({ defaultId: "a", accounts: [ready("a"), err1, key("k-ok1", null), err2, key("k-ok2", null)],
      usage: [snapshot("a", [window(100)])], model: null, now, keys: true })).toEqual(["k-ok1", "k-ok2", "k-err1", "k-err2", "a"]);
  });
  it("keeps subscription model detection independent of key model lists", () => {
    const input = { defaultId: "a", accounts: [ready("a"), key("k", ["m-2"])],
      usage: [snapshot("a", [window(10)], { models: ["m-1"] })], model: "m-2", now, keys: true };
    expect(defaultBlocker(input)).toBeNull();
    expect(keysOpen(input)).toBe(false);
    expect(launchOrder(input)).toEqual(["a"]);
  });
});

describe("going back from a key", () => {
  const base = { defaultId: "a", fromId: "k" as string | null, accounts: [ready("a"), ready("b"), key("k")], model: null, now };
  it("returns to the subscription it left once a reading shows room", () => {
    expect(returnTarget({ ...base, returnTo: "a", usage: [snapshot("a", [window(10)])] })).toBe("a");
  });
  it("stays on the key without a reading, or while the target is still used up", () => {
    expect(returnTarget({ ...base, returnTo: "a", usage: [] })).toBeNull();
    expect(returnTarget({ ...base, returnTo: "a", usage: [snapshot("a", [window(100)]), snapshot("b", [window(100)])] })).toBeNull();
  });
  it("returns to another subscription when the one it left is gone or lacks the model", () => {
    expect(returnTarget({ ...base, defaultId: "b", returnTo: "gone", usage: [snapshot("b", [window(10)])] })).toBe("b");
    expect(returnTarget({ ...base, returnTo: "a", model: "m-2",
      usage: [snapshot("a", [window(10)], { models: ["m-1"] }), snapshot("b", [window(10)], { models: ["m-2"] })] })).toBe("b");
  });
  it("treats a model listed by the current key as known when checking subscription compatibility", () => {
    const withKeyModels = { defaultId: "a", fromId: "k", accounts: [ready("a"), key("k", ["m-x"])], model: "m-x", now, returnTo: "a" };
    expect(returnTarget({ ...withKeyModels, usage: [snapshot("a", [window(10)], { models: ["m-1"] })] })).toBeNull();
    expect(returnTarget({ ...withKeyModels, usage: [snapshot("a", [window(10)], { models: null })] })).toBe("a");
  });
  it("falls back to the first subscription when anchor is missing, ignores unavailable readings, and accepts stale readings with room", () => {
    expect(returnTarget({ ...base, defaultId: null, returnTo: "k", usage: [snapshot("a", [window(100, earlier)], { status: "stale" })] })).toBe("a");
    expect(returnTarget({ ...base, returnTo: "a", usage: [snapshot("a", [window(10)], { status: "unavailable" })] })).toBeNull();
    expect(returnTarget({ defaultId: null, fromId: "k", returnTo: null, accounts: [key("k")], usage: [], model: null, now })).toBeNull();
  });
});

describe("keysAllowed", () => {
  const base = { keyFallback: { claude: true, codex: true }, fallback: { claude: true, codex: true }, defaults: { claude: "a", codex: null } };
  it("needs the opt-in, fallback and a default account", () => {
    expect(keysAllowed(base, "claude")).toBe(true);
    expect(keysAllowed(base, "codex")).toBe(false);
    expect(keysAllowed({ ...base, keyFallback: { claude: false, codex: true } }, "claude")).toBe(false);
    expect(keysAllowed({ ...base, fallback: { claude: false, codex: true } }, "claude")).toBe(false);
  });
});
