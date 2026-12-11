import { describe, expect, it } from "vitest";
import { parseLimitMessage, withLimitEvidence } from "../server/limit-message";
import { defaultBlocker } from "../server/selection";
import type { UsageSnapshot } from "../shared/contracts";

const NOW = Date.parse("2026-12-10T22:05:00Z");
const MSG = "[System Error] You've hit your 5-hour limit · resets 10:40pm (UTC)";

describe("the provider's limit message in a turn", () => {
  it("is found, with its reset placed later today", () => {
    expect(parseLimitMessage(MSG, NOW)).toEqual({ resetsAt: "2026-12-10T22:40:00.000Z" });
  });
  it("rolls a reset time already past today to tomorrow", () => {
    expect(parseLimitMessage("You've hit your weekly limit · resets 9am (UTC)", NOW)?.resetsAt).toBe("2026-12-11T09:00:00.000Z");
  });
  it("still matches inside a JSON-escaped timeline, with either apostrophe", () => {
    expect(parseLimitMessage(JSON.stringify({ text: MSG }), NOW)).not.toBeNull();
    expect(parseLimitMessage(JSON.stringify({ text: "You’ve hit your 5-hour limit · resets 10:40pm (UTC)" }), NOW)).not.toBeNull();
  });
  it("is not found in an ordinary turn, and a message without a UTC reset has a null reset", () => {
    expect(parseLimitMessage("All done. The tests pass.", NOW)).toBeNull();
    expect(parseLimitMessage("You've hit your usage limit.", NOW)).toEqual({ resetsAt: null });
  });
});

const reading = (pct: number): UsageSnapshot => ({ accountId: "work", provider: "claude", status: "ok", plan: "max",
  windows: [{ id: "five_hour", label: "5h", usedPercent: pct, windowDurationMins: 300, resetsAt: "2026-12-10T22:40:00Z", scope: "account" }] }) as UsageSnapshot;

describe("a limit message as usage evidence", () => {
  it("makes an account whose cached reading says 88% count as used up", () => {
    const usage = withLimitEvidence([reading(88)], "work", { resetsAt: "2026-12-10T22:40:00.000Z" }, NOW);
    expect(defaultBlocker({ defaultId: "work", accounts: [{ id: "work", provider: "claude", kind: "subscription", authStatus: "ready" }] as never, usage, model: null, now: NOW })).toBe("exhausted");
    expect(defaultBlocker({ defaultId: "work", accounts: [{ id: "work", provider: "claude", kind: "subscription", authStatus: "ready" }] as never, usage: [reading(88)], model: null, now: NOW })).toBeNull();
  });
  it("leaves a reading that already proves it alone, and other accounts untouched", () => {
    const full = reading(100);
    expect(withLimitEvidence([full], "work", { resetsAt: null }, NOW)).toEqual([full]);
    const other = { ...reading(10), accountId: "personal" };
    expect(withLimitEvidence([other], "work", { resetsAt: null }, NOW)).toEqual([other]);
  });
});
