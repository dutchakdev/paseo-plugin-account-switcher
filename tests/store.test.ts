import { afterEach, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore, launchTarget, readRegistry, type Registry } from "../server/store";
import { AccountSchema } from "../shared/contracts";
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
it("persists prepared selection separately and prevents removing an account used by an agent", async () => {
 const root = await mkdtemp(join(tmpdir(), "account-store-")); roots.push(root);
 const store = new AccountStore(root); await store.initialize({claude:join(root,"claude"),codex:join(root,"codex")});
 const a = await store.add("codex", "Work");
 await store.prepare("agent-1", "codex", a.id);
 expect((await store.snapshot()).bindings[0]).toMatchObject({ currentAccountId: "system-codex", pendingAccountId: a.id });
 const reopened = new AccountStore(root);
 expect((await reopened.snapshot()).bindings[0]?.pendingAccountId).toBe(a.id);
 await expect(reopened.remove(a.id)).rejects.toThrow(/used/);
});
it("migrates only exact legacy system labels and preserves user labels and registry state", async () => {
 const root = await mkdtemp(join(tmpdir(), "account-label-migration-")); roots.push(root);
 const sourceHomes = {claude:join(root,"claude"),codex:join(root,"codex")};
 const store = new AccountStore(root); await store.initialize(sourceHomes);
 const managed = await store.add("codex", "Поточний CLI · Codex");
 await store.prepare("existing-agent", "codex", managed.id);
 await store.change(state => {
  state.accounts.find(account => account.id === "system-claude")!.label = "Поточний CLI · Claude";
  state.accounts.find(account => account.id === "system-codex")!.label = "Поточний CLI · Codex";
  const system = state.accounts.find(account => account.id === "system-codex")!;
  state.accounts.push({...system,id:"custom-system",label:"Мій Codex"});
  state.accounts.push({...system,id:"near-match-system",label:"Поточний CLI · Codex custom"});
  state.accounts.push({...system,id:"wrong-provider-system",label:"Поточний CLI · Claude"});
  state.defaults.codex = managed.id;
  state.integration.error = "Історична помилка";
 });
 const before = await store.read();
 const reopened = new AccountStore(root); await reopened.initialize(sourceHomes);
 const expected = structuredClone(before);
 expected.accounts.find(account => account.id === "system-claude")!.label = "Current CLI · Claude";
 expected.accounts.find(account => account.id === "system-codex")!.label = "Current CLI · Codex";
 expect(await reopened.read()).toEqual(expected);
 const migratedBytes = await readFile(join(root,"registry.json"),"utf8");
 await reopened.initialize(sourceHomes);
 expect(await readFile(join(root,"registry.json"),"utf8")).toBe(migratedBytes);
});

it("reads a 0.6 registry without a fallback choice as fallback on, and keeps a choice once made", async () => {
 const root = await mkdtemp(join(tmpdir(), "account-fallback-migration-")); roots.push(root);
 const sourceHomes = {claude:join(root,"claude"),codex:join(root,"codex")};
 const store = new AccountStore(root); await store.initialize(sourceHomes);
 const legacy = JSON.parse(await readFile(join(root,"registry.json"),"utf8"));
 delete legacy.fallback;
 await writeFile(join(root,"registry.json"), JSON.stringify(legacy));
 expect((await store.read()).fallback).toEqual({claude:true,codex:true});
 await store.change(state => { state.fallback.codex = false; });
 expect((await new AccountStore(root).read()).fallback).toEqual({claude:true,codex:false});
 expect((await store.snapshot()).fallback).toEqual({claude:true,codex:false});
});

it("reads a registry without an automatic failover choice as off for both providers, and keeps a choice once made", async () => {
 const root = await mkdtemp(join(tmpdir(), "account-auto-failover-")); roots.push(root);
 const sourceHomes = {claude:join(root,"claude"),codex:join(root,"codex")};
 const store = new AccountStore(root); await store.initialize(sourceHomes);
 const legacy = JSON.parse(await readFile(join(root,"registry.json"),"utf8"));
 delete legacy.autoFailover;
 await writeFile(join(root,"registry.json"), JSON.stringify(legacy));
 expect((await store.read()).autoFailover).toEqual({claude:false,codex:false});
 expect((await store.snapshot()).autoFailover).toEqual({claude:false,codex:false});
 await store.change(state => { state.autoFailover.claude = true; });
 expect((await new AccountStore(root).read()).autoFailover).toEqual({claude:true,codex:false});
 expect((await store.snapshot()).autoFailover).toEqual({claude:true,codex:false});
});

it("reads a registry from before API keys with subscription defaults", async () => {
 const root = await mkdtemp(join(tmpdir(), "account-api-key-migration-")); roots.push(root);
 const sourceHomes = {claude:join(root,"claude"),codex:join(root,"codex")};
 const store = new AccountStore(root); await store.initialize(sourceHomes);
 const managed = await store.add("claude", "Work");
 await store.prepare("agent-1", "claude", managed.id);
 const legacy = JSON.parse(await readFile(join(root,"registry.json"),"utf8"));
 delete legacy.keyFallback;
 for (const account of legacy.accounts) { delete account.kind; delete account.models; delete account.keyHint; }
 for (const binding of legacy.bindings) { delete binding.returnTo; }
 await writeFile(join(root,"registry.json"), JSON.stringify(legacy));
 const registry = await readRegistry(root);
 expect(registry.accounts.length).toBeGreaterThan(0);
 expect(registry.accounts.every(a => a.kind === "subscription" && a.models === null)).toBe(true);
 expect(registry.keyFallback).toEqual({ claude: false, codex: false });
 expect(registry.bindings.length).toBeGreaterThan(0);
 expect(registry.bindings.every(b => b.returnTo === null)).toBe(true);
 expect((await store.snapshot()).keyFallback).toEqual({ claude: false, codex: false });
 await store.change(state => { state.keyFallback.claude = true; });
 expect((await new AccountStore(root).read()).keyFallback).toEqual({ claude: true, codex: false });
 expect((await store.snapshot()).keyFallback).toEqual({ claude: true, codex: false });
});

it("adds an API key account as a managed account of kind apiKey", async () => {
 const root = await mkdtemp(join(tmpdir(), "account-add-api-key-")); roots.push(root);
 const store = new AccountStore(root); await store.initialize({claude:join(root,"claude"),codex:join(root,"codex")});
 const account = await store.add("claude", "Backup", "apiKey");
 expect(account).toMatchObject({ kind: "apiKey", source: "managed", authStatus: "needs_auth", models: null });
 const parsed = AccountSchema.parse(account);
 expect(parsed).toMatchObject({ kind: "apiKey" });
 expect(parsed).not.toHaveProperty("models");
 expect(parsed).not.toHaveProperty("home");
 expect(parsed).not.toHaveProperty("identityKey");
 const sub = await store.add("codex", "Work");
 expect(sub.kind).toBe("subscription");
 const snap = await store.snapshot();
 const snapAccount = snap.accounts.find(a => a.id === account.id);
 expect(snapAccount).toMatchObject({ kind: "apiKey" });
 expect(snapAccount).not.toHaveProperty("models");
 expect(snapAccount).not.toHaveProperty("home");
 expect(snapAccount).not.toHaveProperty("identityKey");
});

it("preserves recovery evidence across sign-out and refuses to re-enroll a bound account", async () => {
 const root = await mkdtemp(join(tmpdir(), "account-recovery-")); roots.push(root);
 const store = new AccountStore(root);
 await store.initialize({claude:join(root,"claude"),codex:join(root,"codex")});
 const account = await store.add("codex", "Team");
 const ready = { identityKey:"workspace", recoveryPrincipal:"member-a", email:null, plan:null, authStatus:"ready" as const };
 await store.updateIdentity(account.id, ready);
 await store.prepare("agent", "codex", account.id);
 const lost = await store.updateIdentity(account.id, { identityKey:null, email:null, plan:null, authStatus:"needs_auth" });
 expect(lost.recoveryPrincipal).toBe("member-a");
 const other = await store.updateIdentity(account.id, { ...ready, recoveryPrincipal:"member-b" });
 expect(other.recoveryPrincipal).toBeNull();
 expect((await store.updateIdentity(account.id, ready)).recoveryPrincipal).toBeNull();
 expect((await store.snapshot()).accounts.find(a=>a.id===account.id)).not.toHaveProperty("recoveryPrincipal");
});

it("never enrolls a key or a legacy subscription reserved for automatic return", async () => {
 const root = await mkdtemp(join(tmpdir(), "account-return-")); roots.push(root);
 const store = new AccountStore(root);
 await store.initialize({claude:join(root,"claude"),codex:join(root,"codex")});
 const sub = await store.add("codex", "Team"), key = await store.add("codex", "Reserve", "apiKey");
 const ready = { identityKey:"workspace", recoveryPrincipal:"member-a", email:null, plan:null, authStatus:"ready" as const };
 expect((await store.updateIdentity(key.id, ready)).recoveryPrincipal).toBeUndefined();
 await store.prepare("agent", "codex", key.id);
 await store.change(state => {
   Object.assign(state.bindings[0], {currentAccountId:key.id, launchAccountId:null, pendingAccountId:null, returnTo:sub.id});
 });
 expect((await store.updateIdentity(sub.id, ready)).recoveryPrincipal).toBeUndefined();
});

it("launches an agent on its pending account before the one it last ran on", () => {
  const binding = (currentAccountId: string | null, launchAccountId: string | null) => ({ agentId: "agent-1", provider: "claude", currentAccountId, launchAccountId });
  const target = (bindings: unknown[], agentId: string | undefined) => launchTarget({ bindings } as unknown as Registry, agentId, "claude").accountId;
  expect(target([binding("work", "other")], "agent-1")).toBe("other");
  expect(target([binding("work", null)], "agent-1")).toBe("work");
  expect(target([binding(null, "other")], "agent-1")).toBe("other");
  expect(target([{ ...binding("work", "other"), provider: "codex" }], "agent-1")).toBeNull();
  expect(target([binding("work", "other")], undefined)).toBeNull();
});
