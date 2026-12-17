import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type { Account, AccountState } from "../shared/contracts";

const KEY = "sk-test-FAKE0000000000001234";
const KEY2 = "sk-test-FAKE9999999999995678";

const fixture = vi.hoisted(() => {
  let slots: unknown[] = [], index = 0;
  const state = {
    accountsData: undefined as AccountState | undefined,
    actionError: null as unknown,
  };
  return {
    state,
    reset() { slots = []; index = 0; state.actionError = null; },
    render() { index = 0; },
    useState<T>(initial: T) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = initial;
      return [slots[slot] as T, (next: T | ((prev: T) => T)) => {
        slots[slot] = typeof next === "function" ? (next as (prev: T) => T)(slots[slot] as T) : next;
      }] as const;
    },
    rpc: vi.fn(),
    openExternal: vi.fn<(url: string) => Promise<void>>(),
    runs: [] as Promise<unknown>[],
  };
});

vi.mock("react", async original => ({ ...await original<typeof import("react")>(), useState: fixture.useState, useEffect: () => {} }));
vi.mock("react-native", () => ({
  View: "View", Text: "Text", TextInput: "TextInput", Pressable: "Pressable", ScrollView: "ScrollView",
  Platform: { OS: "web" }, Linking: { openURL: vi.fn() },
}));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: (contract: { name: string }) => (input: unknown) => fixture.rpc(contract.name, input) }));
vi.mock("@getpaseo/plugin/client/react-native", () => ({ Icon: "Icon", Modal: Object.assign(() => null, { Content: () => null }) }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SettingsCard: "SettingsCard", SettingsSection: "SettingsSection", SettingsSelect: "SettingsSelect",
  SettingsSwitch: "SettingsSwitch", SettingsAction: "SettingsAction",
}));
vi.mock("../client/data", () => ({
  useAccountsData: () => ({ accounts: { data: fixture.state.accountsData, isPending: false, error: null }, usage: { data: undefined, error: null } }),
  useNow: () => Date.parse("2026-12-08T12:00:00Z"),
  useAction: () => ({
    isPending: false,
    get error() { return fixture.state.actionError; },
    run: (action: () => Promise<unknown>) => {
      fixture.state.actionError = null;
      fixture.runs.push(action().catch(error => { fixture.state.actionError = error; }));
    },
  }),
}));
vi.mock("../client/web", () => ({
  openExternal: (url: string) => fixture.openExternal(url),
  prefersCopiedLink: () => false,
}));

const { AddKeyForm, ReplaceKeyForm } = await import("../client/add-key");
const { AccountsSurface } = await import("../client/accounts");
const { Button, Field, InlineAction } = await import("../client/components");
const { SettingsCard, SettingsSection, SettingsSwitch } = await import("@getpaseo/plugin/client/ui");

type AnyProps = Record<string, unknown> & { children?: unknown };
type Node = ReactElement<AnyProps>;

function elements(node: unknown): Node[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as Node;
  return [element, ...elements(element.props.children)];
}

function text(tree: unknown): string {
  return elements(tree).flatMap(e => [e.props.children].flat()).filter(c => typeof c === "string").join(" ");
}

function button(tree: unknown, label: string) {
  return elements(tree).find(e => e.type === Button && (e.props.label === label || e.props.children === label));
}

function inlineAction(tree: unknown, label: string) {
  return elements(tree).find(e => e.type === InlineAction && e.props.children === label);
}

function fields(tree: unknown) {
  return elements(tree).filter(e => e.type === Field);
}

const theme = {
  colors: {
    foreground: "#000", foregroundMuted: "#666", border: "#ccc",
    surface0: "#fff", surface1: "#f9f9f9", surface2: "#eee",
    accent: "#06f", accentForeground: "#fff",
    statusSuccess: "#0a0", statusWarning: "#c80", statusDanger: "#d00",
  },
} as never;

const baseState = (patch: Partial<AccountState> = {}): AccountState => ({
  accounts: [],
  bindings: [],
  defaults: { claude: null, codex: null, cursor: null },
  fallback: { claude: true, codex: true },
  autoFailover: { claude: false, codex: false },
  keyFallback: { claude: false, codex: false },
  integration: { enabled: true, error: null },
  providers: { claude: { available: true, integrated: true }, codex: { available: true, integrated: true }, cursor: { available: false, integrated: false } },
  ...patch,
});

const subAccount = (id: string, provider: "claude" | "codex" = "claude"): Account => ({
  id, provider, kind: "subscription", source: "managed", label: `Sub ${id}`,
  email: null, plan: "Pro", authStatus: "ready", createdAt: "2026-12-08", login: null,
});

const keyAccount = (id: string, provider: "claude" | "codex" = "claude"): Account & { provider: "claude" | "codex" } => ({
  id, provider, kind: "apiKey", keyHint: "…1234", source: "managed", label: `Key ${id}`,
  email: null, plan: "API key", authStatus: "ready", createdAt: "2026-12-08", login: null,
});

beforeEach(() => {
  fixture.reset();
  fixture.rpc.mockReset().mockResolvedValue({});
  fixture.openExternal.mockReset().mockResolvedValue(undefined);
  fixture.runs.length = 0;
  fixture.state.accountsData = undefined;
});

describe("AddKeyForm", () => {
  it("adds a key and forgets the typed value on success", async () => {
    const created = keyAccount("k1", "claude");
    fixture.rpc.mockResolvedValueOnce(created);
    const onClose = vi.fn();
    const onAdded = vi.fn();
    const render = () => {
      fixture.render();
      return AddKeyForm({ provider: "claude", theme, host: { id: "host" }, onClose, onAdded });
    };

    const initial = render();
    const [nameField, keyField] = fields(initial);
    expect(keyField.props).toMatchObject({
      secureTextEntry: true,
      autoCapitalize: "none",
      autoCorrect: false,
      autoComplete: "off",
      textContentType: "none",
      accessibilityLabel: "API key",
    });
    expect(text(initial)).toContain("Balance not available. Set a monthly spend limit in the Claude Console to your monthly credits.");

    (nameField.props.onChangeText as (v: string) => void)("Backup");
    (keyField.props.onChangeText as (v: string) => void)(KEY);
    (button(render(), "Add")!.props.onPress as () => void)();
    await Promise.all(fixture.runs);

    expect(fixture.rpc).toHaveBeenCalledWith("accounts.add-key", { provider: "claude", label: "Backup", key: KEY });
    expect(onAdded).toHaveBeenCalledWith(created);
    expect(onClose).toHaveBeenCalledOnce();
    expect(fields(render())[1].props.value).toBe("");
  });

  it("clears the key field and shows RPC errors inline when adding fails", async () => {
    fixture.rpc.mockRejectedValueOnce(new Error("The key was rejected."));
    const onClose = vi.fn();
    const render = () => {
      fixture.render();
      return AddKeyForm({ provider: "codex", theme, host: { id: "host" }, onClose });
    };

    const [nameField, keyField] = fields(render());
    (nameField.props.onChangeText as (v: string) => void)("Backup");
    (keyField.props.onChangeText as (v: string) => void)(KEY);
    (button(render(), "Add")!.props.onPress as () => void)();
    await Promise.all(fixture.runs);

    const after = render();
    expect(fields(after)[1].props.value).toBe("");
    expect(onClose).not.toHaveBeenCalled();
    expect(text(after)).toContain("The key was rejected.");
    expect(text(after)).not.toContain(KEY);
  });

  it("opens the verified spend-limits page for the provider", async () => {
    const render = (provider: "claude" | "codex") => {
      fixture.render();
      return AddKeyForm({ provider, theme, host: { id: "host" }, onClose: vi.fn() });
    };

    (inlineAction(render("claude"), "Open spend limits")!.props.onPress as () => void)();
    expect(fixture.openExternal).toHaveBeenCalledWith("https://platform.claude.com/spending/spend-limits");

    fixture.reset();
    const codexTree = render("codex");
    expect(text(codexTree)).toContain("Balance not available. In the OpenAI Platform, set a monthly spend limit to your monthly credits and turn on Enforce a hard limit.");
    (inlineAction(codexTree, "Open spend limits")!.props.onPress as () => void)();
    expect(fixture.openExternal).toHaveBeenLastCalledWith("https://platform.openai.com/settings/organization/limits");

    fixture.openExternal.mockRejectedValueOnce(new Error("Copy the sign-in link and open it in your browser."));
    (inlineAction(render("codex"), "Open spend limits")!.props.onPress as () => void)();
    await vi.waitFor(() => expect(text(render("codex"))).toContain("https://platform.openai.com/settings/organization/limits"));
  });
});

describe("ReplaceKeyForm", () => {
  it("replaces a key and clears the input on both success and failure", async () => {
    const account = keyAccount("k1", "claude");
    const onClose = vi.fn();
    const render = () => {
      fixture.render();
      return ReplaceKeyForm({ account, theme, host: { id: "host" }, onClose });
    };

    const initial = render();
    const [keyField] = fields(initial);
    expect(keyField.props).toMatchObject({
      secureTextEntry: true,
      autoCapitalize: "none",
      autoCorrect: false,
      autoComplete: "off",
      textContentType: "none",
      accessibilityLabel: "API key",
    });
    expect(text(initial)).toContain("Balance not available. Set a monthly spend limit in the Claude Console to your monthly credits.");

    fixture.rpc.mockRejectedValueOnce(new Error("Could not verify the key; try again."));
    (keyField.props.onChangeText as (v: string) => void)(KEY2);
    (button(render(), "Replace key")!.props.onPress as () => void)();
    await Promise.all(fixture.runs);

    const failed = render();
    expect(fields(failed)[0].props.value).toBe("");
    expect(onClose).not.toHaveBeenCalled();
    expect(text(failed)).toContain("Could not verify the key; try again.");
    expect(text(failed)).not.toContain(KEY2);

    fixture.rpc.mockResolvedValueOnce(account);
    (fields(failed)[0].props.onChangeText as (v: string) => void)(KEY);
    (button(render(), "Replace key")!.props.onPress as () => void)();
    await Promise.all(fixture.runs);

    expect(fixture.rpc).toHaveBeenLastCalledWith("accounts.replace-key", { accountId: "k1", key: KEY });
    expect(onClose).toHaveBeenCalledOnce();
    expect(fields(render())[0].props.value).toBe("");
  });
});

describe("AccountsSurface API key layout and opt-in switch", () => {
  const renderSurface = (state: AccountState) => {
    fixture.state.accountsData = state;
    fixture.render();
    return AccountsSurface({
      theme, layout: { compact: false } as never, host: { id: "host" } as never,
      onChanged: vi.fn(),
    } as never);
  };

  function providerSection(tree: unknown, title: string) {
    return elements(tree).find(e => e.type === SettingsSection && e.props.title === title)!;
  }

  it("shows API keys section with Add API key only when CLI is available, and counts subscriptions only for No accounts", () => {
    const tree = renderSurface(baseState({
      accounts: [keyAccount("k1", "claude")],
      providers: { claude: { available: true, integrated: true }, codex: { available: false, integrated: false }, cursor: { available: false, integrated: false } },
    }));

    const claude = providerSection(tree, "Claude");
    expect(text(claude)).toContain("No accounts.");
    expect(text(claude)).toContain("API keys");
    const addKeyAction = inlineAction(claude, "Add API key")!;
    expect(addKeyAction).toBeDefined();
    (addKeyAction.props.onPress as () => void)();
    const opened = providerSection(renderSurface(baseState({
      accounts: [keyAccount("k1", "claude")],
      providers: { claude: { available: true, integrated: true }, codex: { available: false, integrated: false }, cursor: { available: false, integrated: false } },
    })), "Claude");
    expect(elements(opened).some(e => e.type === AddKeyForm && e.props.provider === "claude")).toBe(true);

    const codex = providerSection(tree, "Codex · ChatGPT");
    expect(inlineAction(codex, "Add API key")).toBeUndefined();
  });

  it("hides the Continue on an API key switch when there are no keys, and shows the settings card when there is a key", async () => {
    const noKeys = renderSurface(baseState({
      accounts: [subAccount("s1", "claude"), subAccount("s2", "claude"), subAccount("c1", "codex")],
    }));
    const claudeNoKeys = providerSection(noKeys, "Claude");
    expect(elements(claudeNoKeys).some(e => e.type === SettingsCard)).toBe(true);
    expect(elements(claudeNoKeys).find(e => e.type === SettingsSwitch && e.props.label === "Continue on an API key")).toBeUndefined();

    const codexOneSub = providerSection(noKeys, "Codex · ChatGPT");
    expect(elements(codexOneSub).some(e => e.type === SettingsCard)).toBe(false);

    fixture.reset();
    const withKey = renderSurface(baseState({
      accounts: [subAccount("s1", "claude"), keyAccount("k1", "claude")],
      defaults: { claude: "s1", codex: null, cursor: null },
      fallback: { claude: true, codex: true },
      keyFallback: { claude: false, codex: false },
    }));
    const claudeWithKey = providerSection(withKey, "Claude");
    expect(text(claudeWithKey)).toContain("When every subscription is used up");
    const toggle = elements(claudeWithKey).find(e => e.type === SettingsSwitch && e.props.label === "Continue on an API key")!;
    expect(toggle).toBeDefined();
    expect(toggle.props.value).toBe(false);
    expect(toggle.props.disabled).toBe(false);
    expect(toggle.props.hint).toBe("New agents and chats move to a key only when no subscription has room, and come back when a limit resets. Keys bill per token.");

    (toggle.props.onValueChange as (v: boolean) => void)(true);
    await Promise.all(fixture.runs);
    expect(fixture.rpc).toHaveBeenCalledWith("accounts.key-fallback", { provider: "claude", enabled: true });
  });

  it("disables Continue on an API key until a default account is chosen", () => {
    const tree = renderSurface(baseState({
      accounts: [subAccount("s1", "claude"), keyAccount("k1", "claude")],
      defaults: { claude: null, codex: null, cursor: null },
      fallback: { claude: true, codex: true },
      keyFallback: { claude: false, codex: false },
    }));
    const toggle = elements(providerSection(tree, "Claude")).find(e => e.type === SettingsSwitch && e.props.label === "Continue on an API key")!;
    expect(toggle.props.disabled).toBe(true);
    expect(toggle.props.hint).toBe("Choose a default account first.");
  });

  it("disables Continue on an API key with the fixed hint when Always use the default is on", () => {
    const tree = renderSurface(baseState({
      accounts: [subAccount("s1", "claude"), keyAccount("k1", "claude")],
      defaults: { claude: "s1", codex: null, cursor: null },
      fallback: { claude: false, codex: true },
      keyFallback: { claude: true, codex: false },
    }));
    const claude = providerSection(tree, "Claude");
    const toggle = elements(claude).find(e => e.type === SettingsSwitch && e.props.label === "Continue on an API key")!;
    expect(toggle.props.disabled).toBe(true);
    expect(toggle.props.hint).toBe("Off while Always use the default is on.");
  });
});
