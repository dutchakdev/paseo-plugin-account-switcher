// Claude reports a turn its limit stopped as completed, and the plugin re-reads the account only when its last reading
// already showed it full. A reading taken before the last few percent ran out (88%, say) then hides the limit, and
// nothing switches. The provider's own message in the turn is direct evidence:
// "You've hit your 5-hour limit · resets 10:40pm (UTC)". This module reads it and turns it into a full account window.
import type { UsageSnapshot, UsageWindow } from "../shared/contracts";
import { fullUntilReset } from "./selection";

export interface LimitHit {
  /** The reset the message names, as an ISO time; null when it names none we can place. */
  resetsAt: string | null;
}

const HIT = /You(?:'|’|\\u2019)?ve hit your [^"\n]{0,60}?limit/i;
const RESET_UTC = /resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(UTC\)/i;
const HOUR = 3_600_000;

/** The limit message in a turn's text, with its reset placed at the next such UTC time after `now`; null without one. */
export function parseLimitMessage(text: string, now: number): LimitHit | null {
  const hit = HIT.exec(text);
  if (!hit) return null;
  const reset = RESET_UTC.exec(text.slice(hit.index, hit.index + 200));
  if (!reset) return { resetsAt: null };
  let hour = Number(reset[1]) % 12;
  if (reset[3].toLowerCase() === "pm") hour += 12;
  const at = new Date(now);
  at.setUTCHours(hour, Number(reset[2] ?? 0), 0, 0);
  if (at.getTime() <= now) at.setUTCDate(at.getUTCDate() + 1);
  return { resetsAt: at.toISOString() };
}

/** The readings with the account marked used up until the message's reset (an hour when it names none), unless a
 * reading already proves it. Only the decision for this turn sees it; the cache is left as read. */
export function withLimitEvidence(usage: readonly UsageSnapshot[], accountId: string, hit: LimitHit, now: number): UsageSnapshot[] {
  const resetsAt = hit.resetsAt ?? new Date(now + HOUR).toISOString();
  const window: UsageWindow = { id: "limit-message", label: "Limit message", usedPercent: 100, windowDurationMins: null, resetsAt, scope: "account" };
  return usage.map(snapshot =>
    snapshot.accountId !== accountId || snapshot.windows.some(item => fullUntilReset(item, now))
      ? snapshot
      : { ...snapshot, windows: [...snapshot.windows, window] });
}
