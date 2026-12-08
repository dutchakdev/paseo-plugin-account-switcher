import type { UsageSnapshot } from "../shared/contracts";
import { defaultBlocker, fullUntilReset, launchOrder, type SelectionAccount } from "./selection";

export type FailoverDecision =
  | { kind: "offer"; fromId: string; toId: string; resetsAt: string | null }
  | { kind: "none"; fromId: string; resetsAt: string | null };

/** What to do after an agent's turn failed on `currentId`. Paseo does not say why a turn failed, so the only evidence
 * is the plugin's own readings: null unless they show the account is used up (a full account-wide window until a future
 * reset, or the provider's own "not allowed"). A plan that lacks the model is not a limit and gives null as well.
 * Readings are taken as given; the caller refreshes them first. `resetsAt` is the latest end of the full windows:
 * the account stays blocked until the last of them resets; null when the evidence carries none.
 * The replacement is the first account a new agent would try instead. */
export function failoverDecision(input: { currentId: string; accounts: readonly SelectionAccount[]; usage: readonly UsageSnapshot[]; model: string | null; now: number; keys?: boolean }): FailoverDecision | null {
  const { currentId, usage, now } = input;
  if (input.accounts.find(account => account.id === currentId)?.kind === "apiKey") return null;
  const evidence = { defaultId: currentId, accounts: input.accounts, usage, model: input.model, now, keys: input.keys };
  if (defaultBlocker(evidence) !== "exhausted") return null;
  const resets = (usage.find(item => item.accountId === currentId)?.windows ?? [])
    .filter(window => fullUntilReset(window, now))
    .map(window => window.resetsAt!)
    .sort((a, b) => Date.parse(b) - Date.parse(a));
  const resetsAt = resets[0] ?? null;
  const toId = launchOrder(evidence).find(id => id !== currentId);
  return toId ? { kind: "offer", fromId: currentId, toId, resetsAt } : { kind: "none", fromId: currentId, resetsAt };
}

/** Whether the account's paid extra usage still has room: a spend window under 100%. Claude then keeps answering past
 * a full 5-hour window, so a completed turn on such an account did not run out. */
export function extraUsageLeft(snapshot: UsageSnapshot | undefined): boolean {
  return !!snapshot?.windows.some(window => window.scope === "spend" && window.usedPercent !== null && window.usedPercent < 100);
}

/** Whether the last reading of an account, read from the cache, gives reason to read it again after a turn that completed:
 * a full account-wide window until a later reset, or the provider's "not allowed" however old, unless paid extra usage
 * still has room. Claude reports a turn its limit stopped as completed, so this keeps every ordinary completed turn from
 * costing a provider request. */
export function mayBeUsedUp(cached: UsageSnapshot | undefined, now: number): boolean {
  return !!cached && !extraUsageLeft(cached) && (cached.usageAllowed === false || cached.windows.some(window => fullUntilReset(window, now)));
}

const HOUR = 3_600_000, MAX_PER_HOUR = 3;
type Switch = { turnKey: string; fromId: string; toId: string; at: number; exempt: boolean };

/** Keeps automatic switching from looping, in memory: one switch per turn, three per agent in the last hour (rolling),
 * and never to an account the agent left in that hour. Exempt switches (moves onto an API key) only enforce the
 * one-per-turn rule and `hasTurn`; they are neither blocked by nor counted toward the hourly cap or the
 * left-within-the-hour list. `allow` only asks; `record` registers a switch that happened. */
export class AutoFailoverGuard {
  private readonly switches = new Map<string, Switch[]>();

  private recent(agentId: string, now: number): Switch[] {
    return (this.switches.get(agentId) ?? []).filter(item => now - item.at < HOUR);
  }

  allow(agentId: string, turnKey: string, fromId: string, toId: string, now: number, exempt = false): boolean {
    if (fromId === toId) return false;
    const recent = this.recent(agentId, now);
    if (recent.some(item => item.turnKey === turnKey)) return false;
    if (exempt) return true;
    const counted = recent.filter(item => !item.exempt);
    return counted.length < MAX_PER_HOUR && !counted.some(item => item.fromId === toId);
  }

  /** Whether this turn already had its automatic switch: a turn reported again must not be offered or switched twice. */
  hasTurn(agentId: string, turnKey: string, now: number): boolean {
    return this.recent(agentId, now).some(item => item.turnKey === turnKey);
  }

  record(agentId: string, turnKey: string, fromId: string, toId: string, now: number, exempt = false): void {
    this.switches.set(agentId, [...this.recent(agentId, now), { turnKey, fromId, toId, at: now, exempt }]);
  }
}
