import * as sdk from "@getpaseo/plugin/client";
import * as ui from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import { View } from "react-native";
import { fitAccountMenu, placeAccountControl } from "./web";
import type { AccountState, Provider } from "../shared/contracts";
import { START_ACCOUNT, StartAccount } from "../shared/start-account";
import { accountLabelWithTag, switcherCandidates } from "./format";
import type { createClientRuntime } from "./runtime";

// The supported 0.11 SDK predates these optional app controls.
type Props = sdk.PluginHostProps;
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

function DesktopControl({ children, draft, theme }: { children: ReactNode; draft: boolean; theme: Props["theme"] }) {
  const ref = useRef<View>(null);
  const { border, surface1 } = theme.colors;
  useLayoutEffect(() => placeAccountControl(ref.current, draft, border, surface1), [draft, border, surface1]);
  return <View ref={ref} collapsable={false} onFocus={fitAccountMenu}>
    <View collapsable={false} style={{ justifyContent: "center", borderRadius: 16, flexShrink: 1 }}>{children}</View>
  </View>;
}

export function registerStartAccount(client: sdk.PluginClientContext, runtime: ReturnType<typeof createClientRuntime>) {
  const host = client as sdk.PluginClientContext & { addComposerItem?: Register };
  const useComposer = (sdk as { useComposer?: () => Composer }).useComposer;
  const Select = (ui as { Select?: SelectControl }).Select;
  if (!host.addComposerItem || !useComposer || !Select) return () => {};

  function ComposerItem({ host, layout, theme }: Props) {
    const composer = useComposer!();
    const state = useSyncExternalStore(runtime.subscribe, runtime.getAccounts, runtime.getAccounts);
    const provider = composer.agent.provider;
    if (composer.context === "agent" || !state || (provider !== "claude" && provider !== "codex") || !Select) return null;
    const saved = StartAccount.safeParse(composer.agent.metadata[START_ACCOUNT]).data;
    const value = saved?.hostId === host.id && saved.provider === provider ? saved.id : "";
    const options = startOptions(state, provider, value);
    if (options.length === 1) return null;
    const picker = <Select icon="Users" title="Starting account" options={options} value={value}
      onValueChange={({ value: id }) => composer.setMetadata({
        [START_ACCOUNT]: id ? { hostId: host.id, provider, id } : null,
      })} />;
    if (layout.platform !== "web" || layout.compact) return picker;
    return <DesktopControl key={composer.context} draft={composer.context === "draft"} theme={theme}>{picker}</DesktopControl>;
  }
  return host.addComposerItem({ id: "starting-account", Component: ComposerItem });
}
