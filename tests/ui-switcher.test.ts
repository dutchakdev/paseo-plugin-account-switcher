import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type { Account, AccountState, UsageSnapshot } from "../shared/contracts";

const fixture = vi.hoisted(() => ({
  rpc: vi.fn(), runs: [] as Promise<unknown>[],
  accounts: undefined as AccountState | undefined,
  usage: undefined as { accounts: UsageSnapshot[] } | undefined,
}));

vi.mock("react", async original => ({ ...await original<typeof import("react")>(), useEffect: () => {}, useMemo: (make: () => unknown) => make() }));
vi.mock("react-native", () => ({ View: "View", Text: "Text", Pressable: "Pressable", ScrollView: "ScrollView", Platform: { OS: "web" } }));
vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: () => ({ status: "idle", provider: "claude", attentionReason: null }),
  usePaseo: () => ({ agents: { ref: () => ({ refresh: async () => null, subscribe: () => () => {} }) } }),
  useRpc: (contract: {name:string}) => (input: unknown) => fixture.rpc(contract.name, input),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: { provider: "claude", status: "idle", activeTurn: null, pendingPermissions: [] }, isPending: false, error: null }),
  useQueryClient: () => ({ setQueryData: () => {} }),
}));
vi.mock("../client/data", () => ({
  useAccountsData: () => ({ accounts: { data: fixture.accounts, error: null }, usage: { data: fixture.usage, error: null } }),
  useNow: () => Date.parse("2026-12-08T12:00:00Z"),
  useAction: () => ({ isPending: false, error: null, run: (action:()=>Promise<unknown>) => fixture.runs.push(action()) }),
}));

const { AgentSwitcher } = await import("../client/switcher");
const { PAID_TAG } = await import("../client/format");

type Node = ReactElement<{ children?: unknown; accessibilityLabel?: string }>;
function elements(node: unknown): Node[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as Node;
  return [element, ...elements(element.props.children)];
}
const text = (tree: unknown) => elements(tree).flatMap(e => [e.props.children].flat()).filter(c => typeof c === "string").join(" | ");
const row = (tree: unknown, label: string) => elements(tree).find(e => e.props.accessibilityLabel === `Prepare account ${label}`)!;

const account = (id: string, kind: Account["kind"]): Account => ({
  id, provider: "claude", kind, source: "managed", label: `Acc ${id}`, email: null, plan: kind === "apiKey" ? "API key" : "Pro",
  authStatus: "ready", createdAt: "2026-12-08", login: null,
});
const snapshot = (accountId: string): UsageSnapshot => ({
  accountId, status: "ok", plan: null, windows: [{ id: "w", label: "5-hour", usedPercent: 40, resetsAt: "2026-12-08T15:00:00Z", scope: "account", windowMinutes: 300 }],
  models: null, usageAllowed: true, fetchedAt: "2026-12-08T11:59:00Z", checkedAt: "2026-12-08T11:59:00Z", nextRetryAt: null, error: null,
} as unknown as UsageSnapshot);

beforeEach(() => {
  fixture.accounts = {
    accounts: [account("sys", "subscription"), account("sub", "subscription"), account("key", "apiKey")],
    bindings: [{ agentId: "agent-1", provider: "claude", currentAccountId: "sys", pendingAccountId: null, status: "ready", error: null }],
    defaults: { claude: "sys", codex: null }, fallback: { claude: true, codex: true }, autoFailover: { claude: false, codex: false },
    keyFallback: { claude: true, codex: false }, integration: { enabled: true, error: null },
    providers: { claude: { available: true, integrated: true }, codex: { available: true, integrated: true } },
  } as unknown as AccountState;
  fixture.usage = { accounts: [snapshot("sys"), snapshot("sub"), snapshot("key")] };
});

describe("AgentSwitcher candidate rows", () => {
  const tree = () => AgentSwitcher({ theme: { colors: {} }, host: { id: "host" }, agentId: "agent-1", onChanged: () => {}, openAccounts: () => {}, close: () => {} } as never);
  it("shows a key with a usage snapshot as paid, without usage text, and a subscription with its usage", () => {
    const rendered = tree();
    const keyText = text(row(rendered, "Acc key"));
    expect(keyText).toContain(PAID_TAG);
    expect(keyText).not.toMatch(/%|left|reset|5-hour/i);
    expect(text(row(rendered, "Acc sub"))).toMatch(/%|left|reset|5-hour/i);
  });
});

it.each(["needs_auth","ready"] as const)("checks an unavailable pending subscription without applying it (%s)",async authStatus=>{
 const state=fixture.accounts!;
 state.accounts[1].authStatus="needs_auth";
 state.bindings[0].pendingAccountId="sub";
 const openAccounts=vi.fn();
 fixture.rpc.mockReset().mockResolvedValue({...state.accounts[1],authStatus});
 const rendered=AgentSwitcher({theme:{colors:{}},host:{id:"host"},agentId:"agent-1",onChanged:vi.fn(),openAccounts,close:vi.fn()} as never);
 const check=elements(rendered).find(e=>e.props.accessibilityLabel==="Check sign-in for Acc sub")!;
 expect(check.props).toMatchObject({disabled:false});
 (check.props as {onPress:()=>void}).onPress();
 await Promise.all(fixture.runs.splice(0));
 expect(fixture.rpc).toHaveBeenCalledExactlyOnceWith("auth.check",{accountId:"sub"});
 expect(openAccounts).toHaveBeenCalledTimes(authStatus==="ready"?0:1);
});

it("lets an existing chat restart on its recovered account",()=>{
 const state=fixture.accounts!;
 state.accounts[0].canRestart=true;
 state.bindings[0].pendingAccountId="sys";
 const rendered=AgentSwitcher({theme:{colors:{}},host:{id:"host"},agentId:"agent-1",onChanged:vi.fn(),openAccounts:vi.fn(),close:vi.fn()} as never);
 expect(row(rendered,"Acc sys").props).toMatchObject({disabled:false});
 expect(text(rendered)).toContain("Restart on this account");
});
