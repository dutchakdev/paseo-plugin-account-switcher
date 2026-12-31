import type { PluginButtonIcon, PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { listAccounts, listUsage, setDefaultAccount, type AccountState, type UsageSnapshot } from "../shared/contracts";
import { defaultCommands } from "./command";
import { currentAccount, currentAccountName, errorMessage, isKey, PAID_SHORT, supportedProvider, usageSummary } from "./format";

// npm installs omit devDependencies, so `@getpaseo/client` types are named through the host SDK entry.
type PaseoAgent = Awaited<ReturnType<PluginClientContext["paseo"]["agents"]["list"]>>["entries"][number]["agent"];
// The owned observation a subscribed listing returns. Only `release` is used, so that much is declared here instead of
// naming the client SDK's type, which npm installs omit.
type DirectorySubscription = { release(): Promise<void> };

export type PillTarget = Readonly<{ workspaceId: string; agentId: string }>;

/**
 * One runtime per installation; teardown also guards late bootstrap/RPC results.
 * The action pill selects a modal target. Its stable custom icon hosts the SDK modal,
 * so the picker stays in the composer context without a separate workspace panel.
 */
export function createClientRuntime(client: PluginClientContext, icon: PluginButtonIcon) {
  const agents = new Map<string, PaseoAgent>();
  const pills = new Map<string, { workspaceId: string; registration: PluginButtonRegistration }>();
  const listeners = new Set<() => void>();
  const directoryChanges = new Set<string>();
  let state: AccountState | undefined;
  let usage: UsageSnapshot[] = [];
  let directoryError: string | null = null;
  let dataError: string | null = null;
  let stopped = false;
  let loadingDirectory = false;
  let loadingData = false;
  let queuedRefresh = false;
  let modalTarget: PillTarget | null = null;
  let observingDirectory = false;
  let directorySubscription: DirectorySubscription | undefined;
  // Command Center entries, keyed by item ID with their title, so a rename re-registers only that entry.
  const defaultItems = new Map<string, { title: string; remove: () => void }>();

  function releaseDirectory(subscription: DirectorySubscription | undefined) {
    if (subscription) void subscription.release().catch((error) => {
      console.error(`Could not release agent account switchers: ${errorMessage(error)}`);
    });
  }

  function notify() { for (const listener of listeners) listener(); }
  function closeModal(expected: PillTarget) {
    // A late dismissal from an older dialog must not close a newer target,
    // including a later opening for the same agent.
    if (modalTarget !== expected) return;
    modalTarget = null; notify();
  }
  function openModal(target: PillTarget) {
    const agent = agents.get(target.agentId);
    if (stopped || !agent || agent.archivedAt || agent.workspaceId !== target.workspaceId || !supportedProvider(agent.provider)) return;
    if (modalTarget?.agentId === target.agentId && modalTarget.workspaceId === target.workspaceId) return;
    modalTarget = { ...target }; notify();
  }
  function removePill(agentId: string) {
    if (modalTarget?.agentId === agentId) closeModal(modalTarget);
    pills.get(agentId)?.registration.remove(); pills.delete(agentId);
  }
  function updatePill(agent: PaseoAgent) {
    const provider = supportedProvider(agent.provider);
    const existing = pills.get(agent.id);
    if (!provider || !agent.workspaceId || agent.archivedAt) {
      removePill(agent.id); return;
    }
    const current = state ? currentAccount(state, agent.id, provider) : undefined;
    const binding = state?.bindings.find((item) => item.agentId === agent.id && item.provider === provider);
    const summary = current && isKey(current) ? PAID_SHORT : usageSummary(usage.find((item) => item.accountId === current?.id));
    const label = !state ? "Account · loading…" : `${currentAccountName(state, agent.id, provider)} · ${summary}${binding?.pendingAccountId ? " →" : ""}${dataError ? " · error" : ""}`;
    const title = `${label}. Choose an account and view limits`;
    if (existing?.workspaceId === agent.workspaceId) { existing.registration.update({ title, label }); return; }
    removePill(agent.id);
    const target: PillTarget = { workspaceId: agent.workspaceId, agentId: agent.id };
    pills.set(agent.id, { workspaceId: agent.workspaceId, registration: client.addComposerPill({
      id: `account-${agent.id}`, workspaceId: agent.workspaceId, agentId: agent.id,
      button: { title, label, icon, behavior: { kind: "action", onPress: () => openModal(target) } },
    }) });
  }
  function updateAllPills() { for (const agent of agents.values()) updatePill(agent); }
  function syncDefaultItems() {
    const wanted = state ? defaultCommands(state) : [];
    for (const [id, item] of defaultItems) if (!wanted.some((command) => command.id === id && command.title === item.title)) { item.remove(); defaultItems.delete(id); }
    for (const command of wanted) {
      if (defaultItems.has(command.id)) continue;
      const remove = client.addCommandCenterItem({ id: command.id, title: command.title, icon: "Users", context: "global",
        keywords: ["account", "default", command.provider],
        async onSelect({ rpc }) { await rpc(setDefaultAccount, { provider: command.provider, accountId: command.accountId }); void refreshData(); } });
      defaultItems.set(command.id, { title: command.title, remove });
    }
  }

  const unsubscribe = client.paseo.agents.subscribe((update) => {
    if (stopped) return;
    const id = update.kind === "upsert" ? update.agent.id : update.agentId;
    if (loadingDirectory) directoryChanges.add(id);
    if (update.kind === "upsert") { agents.set(id, update.agent); updatePill(update.agent); }
    else { agents.delete(id); removePill(id); }
  });

  async function refreshDirectory() {
    if (stopped || loadingDirectory) return;
    loadingDirectory = true;
    directoryChanges.clear();
    try {
      const listed = new Map<string, PaseoAgent>();
      let cursor: string | undefined;
      do {
        // Establish one host-owned observation. Pagination and polling are plain
        // reads, so they neither leak observations nor replace the legacy filter.
        const observe = !observingDirectory && !cursor;
        const result = await client.paseo.agents.list({ scope: "active", page: { limit: 100, ...(cursor ? { cursor } : {}) }, ...(observe ? { subscribe: {} } : {}) });
        const subscription = (result as typeof result & { subscription?: DirectorySubscription }).subscription;
        if (stopped) { releaseDirectory(subscription); return; }
        if (observe) { observingDirectory = true; directorySubscription = subscription; }
        for (const entry of result.entries) listed.set(entry.agent.id, entry.agent);
        const next = result.pageInfo.hasMore ? result.pageInfo.nextCursor ?? undefined : undefined;
        if (next && next === cursor) throw new Error("Could not load the next page of agents.");
        cursor = next;
      } while (cursor);
      for (const [id, agent] of listed) if (!directoryChanges.has(id)) agents.set(id, agent);
      for (const id of agents.keys()) if (!listed.has(id) && !directoryChanges.has(id)) {
        agents.delete(id); removePill(id);
      }
      directoryError = null;
      updateAllPills();
    } catch (error) {
      if (!stopped) directoryError = `Could not refresh agent account switchers: ${errorMessage(error)}`;
    } finally { loadingDirectory = false; if (!stopped) notify(); }
  }

  async function refreshData() {
    if (stopped) return;
    if (loadingData) { queuedRefresh = true; return; }
    loadingData = true;
    try {
      let usagePending = true;
      const accounts = client.rpc(listAccounts, {});
      // Read cached usage without renewing the visible-panel lease from a closed pill.
      const limits = client.rpc(listUsage, {}).finally(() => { usagePending = false; });
      const preview = accounts.then((next) => {
        if (stopped) return;
        state = next;
        if (usagePending) { updateAllPills(); notify(); }
      });
      const [accountsResult, usageResult, previewResult] = await Promise.allSettled([accounts, limits, preview]);
      if (stopped) return;
      if (usageResult.status === "fulfilled") usage = usageResult.value.accounts;
      dataError = accountsResult.status === "rejected" ? `Could not refresh accounts: ${errorMessage(accountsResult.reason)}`
        : usageResult.status === "rejected" ? `Could not refresh limits: ${errorMessage(usageResult.reason)}`
        : previewResult.status === "rejected" ? `Could not refresh account switchers: ${errorMessage(previewResult.reason)}` : null;
      updateAllPills(); syncDefaultItems(); notify();
    } catch (error) {
      if (!stopped) { dataError = `Could not refresh account switchers: ${errorMessage(error)}`; notify(); }
    } finally {
      loadingData = false;
      if (queuedRefresh && !stopped) { queuedRefresh = false; void refreshData(); }
    }
  }

  void refreshDirectory();
  void refreshData();
  const timer = setInterval(() => { void refreshDirectory(); void refreshData(); }, 30_000);
  return {
    refresh() { void refreshDirectory(); void refreshData(); },
    getAccounts: () => state,
    getError: () => directoryError ?? dataError,
    getModalTarget: () => modalTarget,
    closeModal,
    openSwitcher: openModal,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    stop() {
      if (stopped) return;
      stopped = true; clearInterval(timer); unsubscribe();
      releaseDirectory(directorySubscription); directorySubscription = undefined;
      if (modalTarget) closeModal(modalTarget);
      listeners.clear();
      for (const { registration } of pills.values()) registration.remove();
      pills.clear(); agents.clear();
      for (const { remove } of defaultItems.values()) remove();
      defaultItems.clear();
    },
  };
}
