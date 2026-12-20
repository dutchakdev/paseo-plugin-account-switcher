import type { Account, AccountState, ApiKeyProvider, Provider, UsageSnapshot, UsageWindow } from "../shared/contracts";

export const providerName: Record<Provider, string> = { claude: "Claude", codex: "Codex · ChatGPT", cursor: "Cursor" };

/** What a key's usage is called wherever a key stands in for a usage summary. */
export const PAID_SHORT = "paid per token";
export const PAID_TAG = `API key · ${PAID_SHORT}`;

export const SPEND_LIMITS: Record<ApiKeyProvider, { console: string; url: string }> = {
  claude: { console: "Claude Console", url: "https://platform.claude.com/spending/spend-limits" },
  codex: { console: "OpenAI Platform", url: "https://platform.openai.com/settings/organization/limits" },
};

export function isKey(account: Pick<Account, "kind" | "provider">): account is { kind: "apiKey"; provider: ApiKeyProvider } {
  return account.kind === "apiKey" && account.provider !== "cursor";
}

export function switcherCandidates(state: AccountState, provider: Provider): Account[] {
  const accounts = state.accounts.filter((account) => account.provider === provider);
  return [...accounts.filter((account) => !isKey(account)), ...accounts.filter(isKey)];
}

/** An account's name where several are listed in a sentence: a key says it is paid. */
export function accountLabelWithTag(account: Pick<Account, "kind" | "label" | "provider">): string {
  return isKey(account) ? `${account.label} (${PAID_TAG})` : account.label;
}

/** The second line of an account in the switcher: a key is paid and has no usage to show. */
export function switcherDetail(account: Account, snapshot: UsageSnapshot | undefined, available: boolean, now: number): string {
  if (isKey(account)) return available ? PAID_TAG : `${PAID_TAG} · ${accountStatus(account, undefined).text.toLowerCase()} · check in Accounts`;
  if (account.login) return "sign-in in progress · finish in Accounts";
  if (account.authStatus === "error") return "cannot access sign-in · check credentials in Accounts";
  if (account.authStatus === "unknown") return "sign-in not confirmed · check in Accounts";
  if (!available) return "sign-in required · check in Accounts";
  return usageSummary(snapshot, now);
}

export function spendLimitSentence(provider: ApiKeyProvider): string {
  // OpenAI only stops requests at its limit when "Enforce a hard limit" is on; a limit alone does not stop requests.
  return provider === "codex"
    ? `Balance not available. In the ${SPEND_LIMITS.codex.console}, set a monthly spend limit to your monthly credits and turn on Enforce a hard limit.`
    : `Balance not available. Set a monthly spend limit in the ${SPEND_LIMITS[provider].console} to your monthly credits.`;
}

export function supportedProvider(value: string): Provider | null {
  const name = value.split("/")[0];
  return name === "claude" || name === "codex" || name === "cursor" ? name : null;
}

export function percent(value: number | null): string {
  return value === null || !Number.isFinite(value) ? "—" : `${Math.round(value * 10) / 10}%`;
}

export function remainingPercent(used: number | null): number | null {
  return used === null || !Number.isFinite(used) ? null : Math.max(0, 100 - used);
}

export function quotaLevel(used: number | null): "unknown" | "normal" | "warning" | "critical" | "exhausted" {
  if (used === null || !Number.isFinite(used)) return "unknown";
  if (used >= 100) return "exhausted";
  if (used >= 95) return "critical";
  if (used >= 80) return "warning";
  return "normal";
}

export function localDate(value: string | null): string {
  if (!value || !Number.isFinite(Date.parse(value))) return "unknown";
  return new Date(value).toLocaleString("en-US", {
    day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

export function resetCountdown(value: string | null, now = Date.now()): string {
  if (!value || !Number.isFinite(Date.parse(value))) return "Reset time unknown";
  const difference = Date.parse(value) - now;
  if (difference <= 0) return "Reset time passed · waiting for new data";
  const minutes = Math.ceil(difference / 60_000);
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor((minutes % 1_440) / 60);
  const rest = minutes % 60;
  return `Resets in ${[days ? `${days} d` : "", hours ? `${hours} hr` : "", rest ? `${rest} min` : ""].filter(Boolean).join(" ")}`;
}

export function windowIsExpired(quota: UsageWindow, now = Date.now()): boolean {
  return quota.resetsAt !== null && Number.isFinite(Date.parse(quota.resetsAt)) && Date.parse(quota.resetsAt) <= now;
}

export function usageSummary(snapshot: UsageSnapshot | undefined, now = Date.now()): string {
  if (!snapshot) return "limits —";
  if (snapshot.status === "needs_auth") return "sign-in required";
  if (snapshot.status === "unavailable") return "limits unavailable";
  const known = snapshot.windows.filter((quota) => quota.usedPercent !== null && Number.isFinite(quota.usedPercent));
  if (!known.length) return snapshot.status === "stale" ? "limits stale" : "limits —";
  const limiting = known.reduce((left, right) => left.usedPercent! >= right.usedPercent! ? left : right);
  const stale = snapshot.status === "stale" || windowIsExpired(limiting, now);
  return `${percent(remainingPercent(limiting.usedPercent))} left${stale ? " · stale" : ""}`;
}

export function currentAccount(state: AccountState, agentId: string, provider: Provider): Account | undefined {
  const binding = state.bindings.find((item) => item.agentId === agentId && item.provider === provider);
  if (binding && binding.currentAccountId === null) return undefined;
  const id = binding ? binding.currentAccountId : `system-${provider}`;
  return state.accounts.find((account) => account.id === id);
}

export function currentAccountName(state: AccountState, agentId: string, provider: Provider): string {
  const binding = state.bindings.find((item) => item.agentId === agentId && item.provider === provider);
  if (binding && binding.currentAccountId === null) return "Account not confirmed";
  return currentAccount(state, agentId, provider)?.label ?? "Account unknown";
}

export function idleForSwitch(agent: {
  status: string;
  activeTurn?: unknown;
  archivedAt?: string | null;
  pendingPermissions: readonly unknown[];
} | null | undefined): boolean {
  return Boolean(agent && (agent.status === "idle" || agent.status === "error") && !agent.archivedAt && !agent.activeTurn && agent.pendingPermissions.length === 0);
}

/** The model an agent runs, from its snapshot: running, then configured, then the `provider/model` suffix. */
export function agentModel(agent: { provider: string; model?: string | null; runtimeInfo?: { model?: string | null } | null } | null | undefined): string | null {
  if (!agent) return null;
  return agent.runtimeInfo?.model || agent.model || agent.provider.split("/")[1] || null;
}

/** Why the agent's next message would fail on the target account, when the plugin can tell. */
export function switchRisk(target: { label: string; models?: readonly string[] | null }, model: string | null): string | null {
  // Plans differ in models: a free ChatGPT plan answers `model_not_found` for a paid-only model.
  if (!model || !target.models || target.models.includes(model)) return null;
  const choices = target.models.length ? ` After switching, choose one of its models: ${target.models.join(", ")}.` : "";
  return `${target.label}'s plan does not offer ${model}, so the next message would fail.${choices}`;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "Could not complete the action. Try again.";
}

export type Tone = "muted" | "success" | "warning" | "danger";

export function quotaTone(used: number | null): Tone {
  const level = quotaLevel(used);
  return level === "exhausted" || level === "critical" ? "danger" : level === "warning" ? "warning" : level === "normal" ? "success" : "muted";
}

/** Windows with a measured percentage first (provider order kept); windows without data are listed separately. */
export function splitWindows(windows: readonly UsageWindow[]): { known: UsageWindow[]; unknown: UsageWindow[] } {
  const known: UsageWindow[] = [];
  const unknown: UsageWindow[] = [];
  for (const quota of windows) (quota.usedPercent !== null && Number.isFinite(quota.usedPercent) ? known : unknown).push(quota);
  return { known, unknown };
}

export function shortDuration(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor((minutes % 1_440) / 60);
  const rest = minutes % 60;
  if (days) return hours ? `${days} d ${hours} hr` : `${days} d`;
  if (hours) return rest ? `${hours} hr ${rest} min` : `${hours} hr`;
  return `${rest} min`;
}

/** Compact reset countdown for one line; the full sentence stays in resetCountdown. */
export function shortCountdown(value: string | null, now = Date.now()): string {
  if (!value || !Number.isFinite(Date.parse(value))) return "reset time unknown";
  const difference = Date.parse(value) - now;
  return difference <= 0 ? "reset time passed" : `in ${shortDuration(difference)}`;
}

export function relativeTime(value: string | null, now = Date.now()): string {
  if (!value || !Number.isFinite(Date.parse(value))) return "unknown";
  const difference = now - Date.parse(value);
  if (difference < 60_000) return "just now";
  return `${shortDuration(difference)} ago`;
}

export function windowLength(minutes: number | null): string | null {
  if (minutes === null || !Number.isFinite(minutes) || minutes <= 0) return null;
  return shortDuration(minutes * 60_000);
}

/** One short freshness line per snapshot; errors are shown separately and never hidden. */
export function freshness(snapshot: UsageSnapshot | undefined, now = Date.now()): { text: string; tone: Tone } {
  if (!snapshot) return { text: "limits not fetched yet", tone: "muted" };
  if (snapshot.status === "needs_auth") return { text: "limits: sign-in required", tone: "warning" };
  if (snapshot.status === "unavailable") return { text: `limits unavailable · checked ${relativeTime(snapshot.checkedAt, now)}`, tone: "danger" };
  const age = relativeTime(snapshot.fetchedAt, now);
  if (snapshot.status === "stale") return { text: `stale data · ${age}`, tone: "warning" };
  const expired = snapshot.windows.some((quota) => windowIsExpired(quota, now));
  return expired ? { text: `reset time passed · data from ${age}`, tone: "warning" } : { text: `updated ${age}`, tone: "muted" };
}

export function accountStatus(account: Account, snapshot: UsageSnapshot | undefined): { text: string; tone: Tone } {
  if (isKey(account)) {
    if (account.authStatus === "ready") return { text: "Key valid", tone: "success" };
    if (account.authStatus === "needs_auth") return { text: "Key rejected", tone: "danger" };
    return { text: "Key not verified", tone: "warning" };
  }
  if (account.login) return { text: "sign-in in progress", tone: "warning" };
  if (account.authStatus === "ready" && snapshot?.status === "needs_auth") return { text: "limits require sign-in", tone: "warning" };
  return {
    ready: { text: "sign-in confirmed", tone: "success" as Tone },
    needs_auth: { text: "sign-in required", tone: "warning" as Tone },
    unknown: { text: "sign-in not checked", tone: "muted" as Tone },
    error: { text: "sign-in unavailable", tone: "warning" as Tone },
  }[account.authStatus];
}

// Every pressable keeps a 44px touch target: the drawn box plus symmetric hit slop that fills the difference.
export const TOUCH_TARGET = 44;
export function targetSlop(boxHeight: number, horizontal = 4): { top: number; bottom: number; left: number; right: number } {
  const vertical = Math.max(0, Math.ceil((TOUCH_TARGET - boxHeight) / 2));
  return { top: vertical, bottom: vertical, left: horizontal, right: horizontal };
}
