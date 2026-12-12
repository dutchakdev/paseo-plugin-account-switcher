import * as sdk from "@getpaseo/plugin/client";
import * as ui from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useSyncExternalStore, type ComponentType } from "react";
import type { AccountState, Provider } from "../shared/contracts";
import { START_ACCOUNT, StartAccount } from "../shared/start-account";
import { accountLabelWithTag, switcherCandidates } from "./format";
import type { createClientRuntime } from "./runtime";

// The supported 0.11 SDK predates these optional app controls.
type Props = { host: { id: string } };
type Register = (item: { id: string; Component: ComponentType<Props> }) => () => void;
type Composer = {
  context: "draft" | "new-workspace" | "agent";
  agent: { provider: string | null; metadata: Readonly<Record<string, unknown>> };
  setMetadata(patch: Record<string, unknown>): Promise<void>;
};
type Option = { value: string; label: string; description?: string };
type SelectControl = ComponentType<{
  icon: string; title: string; options: Option[]; value: string;
  onValueChange(event: { value: string }): Promise<void>;
}>;

export function startOptions(state: AccountState, provider: Provider, selected: string): Option[] {
  const preferred = state.defaults[provider];
  const locked = preferred && !state.fallback[provider];
  const accounts = switcherCandidates(state, provider).filter(account =>
    state.providers[provider].integrated && (!locked || preferred === account.id) &&
    account.authStatus === "ready" && !account.login);
  const options: Option[] = [{ value: "", label: "Account", description: "Use the normal startup settings" }];
  for (const account of accounts) {
    options.push({ value: account.id, label: accountLabelWithTag(account),
      description: [account.id === preferred && "Default", account.keyHint || account.email || account.plan].filter(Boolean).join(" · ") });
  }
  if (selected && !accounts.some(account => account.id === selected)) {
    options.push({ value: selected, label: "Account unavailable", description: "Choose another account before starting" });
  }
  return options;
}

// Only the composer owns the first agent's metadata. A setup field's setMetadata would
// write to the workspace instead. Share the mounted New workspace composer within this
// installation only. When multiple forms are mounted, keep controls beside their own models.
export function registerStartAccount(client: sdk.PluginClientContext, runtime: ReturnType<typeof createClientRuntime>) {
  const host = client as sdk.PluginClientContext & { addComposerItem?: Register; addNewWorkspaceItem?: Register };
  const useComposer = (sdk as { useComposer?: () => Composer }).useComposer;
  const Select = (ui as { Select?: SelectControl }).Select;
  if (!host.addComposerItem || !useComposer || !Select) return () => {};
  const forms = new Set<Composer>();
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const notify = () => { for (const listener of listeners) listener(); };
  const current = () => forms.size === 1 ? forms.values().next().value : undefined;
  const inline = () => !host.addNewWorkspaceItem || forms.size > 1;

  function Picker({ host, composer }: Props & { composer: Composer }) {
    const state = useSyncExternalStore(runtime.subscribe, runtime.getAccounts, runtime.getAccounts);
    const provider = composer.agent.provider;
    if (!state || (provider !== "claude" && provider !== "codex") || !Select) return null;
    const saved = StartAccount.safeParse(composer.agent.metadata[START_ACCOUNT]).data;
    const value = saved?.hostId === host.id && saved.provider === provider ? saved.id : "";
    const options = startOptions(state, provider, value);
    if (options.length === 1) return null;
    return <Select icon="Users" title="Starting account" options={options} value={value}
      onValueChange={({ value: id }) => composer.setMetadata({
        [START_ACCOUNT]: id ? { hostId: host.id, provider, id } : null,
      })} />;
  }
  function SetupItem(props: Props) {
    const composer = useSyncExternalStore(subscribe, current, current);
    return composer ? <Picker {...props} composer={composer} /> : null;
  }
  function ComposerItem(props: Props) {
    const composer = useComposer!();
    const showInline = useSyncExternalStore(subscribe, inline, inline);
    useLayoutEffect(() => {
      if (composer.context !== "new-workspace") return;
      forms.add(composer);
      notify();
      return () => { forms.delete(composer); notify(); };
    }, [composer]);
    if (composer.context === "agent" || (composer.context === "new-workspace" && !showInline)) return null;
    return <Picker {...props} composer={composer} />;
  }
  const removeComposer = host.addComposerItem({ id: "starting-account", Component: ComposerItem });
  try {
    const removeSetup = host.addNewWorkspaceItem?.({ id: "starting-account", Component: SetupItem });
    return () => { try { removeSetup?.(); } finally { removeComposer(); } };
  } catch (error) {
    removeComposer();
    throw error;
  }
}
