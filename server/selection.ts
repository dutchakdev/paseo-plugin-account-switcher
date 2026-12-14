import type { AccountKind, ApiKeyProvider, Provider, UsageSnapshot, UsageWindow } from "../shared/contracts";

export type SelectionAccount = { id: string; authStatus: string; loginToken?: string | null; kind?: AccountKind; models?: readonly string[] | null };
export type Blocker = "exhausted" | "model";

// Only limits that stop every request of the account count; a model's own week or extra paid usage do not.
export const binding = (window: UsageWindow) => window.scope === "account";
export const inEffect = (window: UsageWindow, now: number) => !window.resetsAt || Date.parse(window.resetsAt) > now;
/** An account-wide window that is full until a known reset still ahead: within a window, use only grows until the reset. */
export const fullUntilReset = (window: UsageWindow, now: number) =>
  binding(window) && window.usedPercent !== null && window.usedPercent >= 100 && window.resetsAt !== null && inEffect(window, now);

/** Why an account would certainly fail a new agent, from provider-reported data only; null when nothing proves it.
 * A full window proves it only with a known future reset: within a window, use only grows until the reset.
 * The provider's verdict and the plan's model list count only from a fresh reading, since both can change. */
export function blocker(snapshot: UsageSnapshot | undefined, model: string | null, now: number): Blocker | null {
  if (!snapshot) return null;
  const fresh = snapshot.status === "ok";
  if (fresh && model && snapshot.models && !snapshot.models.includes(model)) return "model";
  if (fresh && snapshot.usageAllowed === false) return "exhausted";
  if (snapshot.status !== "ok" && snapshot.status !== "stale") return null;
  return snapshot.windows.some(window => fullUntilReset(window, now)) ? "exhausted" : null;
}

/** Percent left in the tightest account-wide window still in effect, or null without data. */
export function room(snapshot: UsageSnapshot | undefined, now: number): number | null {
  const left = (snapshot?.windows ?? []).filter(window => binding(window) && window.usedPercent !== null && inEffect(window, now)).map(window => 100 - window.usedPercent!);
  return left.length ? Math.max(0, Math.min(...left)) : null;
}

const isKey = (account: SelectionAccount) => account.kind === "apiKey";
const signedIn = (account: SelectionAccount) => account.authStatus === "ready" && !account.loginToken;
const keyEligible = (account: SelectionAccount) => (account.authStatus === "ready" || account.authStatus === "error") && !account.loginToken;

function subscriptionContext(input: { accounts: readonly SelectionAccount[]; usage: readonly UsageSnapshot[]; model: string | null }) {
  const subs = input.accounts.filter(account => !isKey(account));
  const snapshotOf = (id: string) => input.usage.find(item => item.accountId === id);
  // The hint is the requested model, before Paseo resolves aliases; one no subscription lists proves nothing.
  const known = subs.some(account => snapshotOf(account.id)?.models?.includes(input.model ?? ""));
  return { subs, snapshotOf, known, subModel: known ? input.model : null };
}

const openForKeys = (subs: readonly SelectionAccount[], snapshotOf: (id: string) => UsageSnapshot | undefined, subModel: string | null, now: number) =>
  !subs.some(account => signedIn(account) && blocker(snapshotOf(account.id), subModel, now) === null) &&
  subs.some(account => signedIn(account) && blocker(snapshotOf(account.id), subModel, now) === "exhausted");

/** Whether paid API keys may be offered or bound for a provider: the opt-in and fallback are on and a default account exists.
 * Automatic failover has its own further switch and is not part of this. */
export function keysAllowed(registry: { keyFallback: Record<ApiKeyProvider, boolean>; fallback: Record<ApiKeyProvider, boolean>; defaults: Record<ApiKeyProvider, string | null> }, provider: Provider): boolean {
  return provider !== "cursor" && registry.keyFallback[provider] && registry.fallback[provider] && registry.defaults[provider] !== null;
}

/** Whether no usable subscription remains and at least one signed-in subscription is exhausted,
 * opening paid API keys when the caller also opted in. */
export function keysOpen(input: Parameters<typeof launchOrder>[0]): boolean {
  const { subs, snapshotOf, subModel } = subscriptionContext(input);
  return openForKeys(subs, snapshotOf, subModel, input.now);
}

/** Accounts a new agent tries, in order. The default leads unless provider data shows it would fail;
 * then signed-in subscriptions follow by room, unknown room last, and the default stays as the last resort.
 * When `keys` is on and every usable subscription ran out, ready API keys that fit the model follow in registry order. */
export function launchOrder(input: { defaultId: string; accounts: readonly SelectionAccount[]; usage: readonly UsageSnapshot[]; model: string | null; now: number; keys?: boolean }): string[] {
  const { defaultId, accounts, now } = input;
  const { subs, snapshotOf, known, subModel } = subscriptionContext(input);
  const spares = subs
    .filter(account => account.id !== defaultId && signedIn(account) && !blocker(snapshotOf(account.id), subModel, now))
    .map((account, index) => ({ id: account.id, index, room: room(snapshotOf(account.id), now) }))
    .sort((a, b) => (b.room ?? -1) - (a.room ?? -1) || a.index - b.index)
    .map(account => account.id);
  let candidates = spares;
  if (input.keys && openForKeys(subs, snapshotOf, subModel, now)) {
    const keyAccounts = accounts.filter(isKey);
    const knownToAny = !!input.model && (known || keyAccounts.some(account => account.models?.includes(input.model!)));
    const fits = keyAccounts
      .filter(account => keyEligible(account) && (!input.model || !knownToAny || !account.models || account.models.includes(input.model)));
    // A verified key before one that could not be checked; registry order within each group.
    candidates = [...fits.filter(account => account.authStatus === "ready"), ...fits.filter(account => account.authStatus !== "ready")].map(account => account.id);
  }
  return blocker(snapshotOf(defaultId), subModel, now) ? [...candidates, defaultId] : [defaultId, ...candidates];
}

/** Why the default was passed over, with the same evidence `launchOrder` used. */
export function defaultBlocker(input: Parameters<typeof launchOrder>[0]): Blocker | null {
  const { snapshotOf, subModel } = subscriptionContext(input);
  return blocker(snapshotOf(input.defaultId), subModel, input.now);
}

/** Subscription an agent running on an API key should return to once a reading shows room, or null to stay on the key. */
export function returnTarget(input: { returnTo: string | null; defaultId: string | null; fromId: string | null; accounts: readonly SelectionAccount[]; usage: readonly UsageSnapshot[]; model: string | null; now: number }): string | null {
  const { subs, snapshotOf, known } = subscriptionContext(input);
  const fromAccount = input.fromId ? input.accounts.find(account => account.id === input.fromId) : undefined;
  const knownByKey = !!input.model && !!fromAccount?.models?.includes(input.model);
  const returnModel = known || knownByKey ? input.model : null;
  const hasSub = (id: string | null): id is string => id !== null && subs.some(account => account.id === id);
  const anchor = hasSub(input.returnTo) ? input.returnTo : hasSub(input.defaultId) ? input.defaultId : subs[0]?.id ?? null;
  if (!anchor) return null;
  const candidates = launchOrder({ defaultId: anchor, accounts: subs, usage: input.usage, model: input.model, now: input.now });
  for (const id of candidates) {
    const account = subs.find(item => item.id === id);
    const snapshot = snapshotOf(id);
    if (!account || !signedIn(account) || !snapshot || (snapshot.status !== "ok" && snapshot.status !== "stale")) continue;
    if (blocker(snapshot, returnModel, input.now) === null) return id;
  }
  return null;
}
