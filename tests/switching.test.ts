import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../server/store";
import type { PaseoApi } from "@getpaseo/client";
import { SwitchRefusal, SwitchService, type SwitchDependencies } from "../server/switching";
import { AccountController } from "../server/controller";
import { atomicWrite } from "../server/files";
const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});

async function fixture() {
 const root=await mkdtemp(join(tmpdir(),"switch-test-"));roots.push(root);
 const store=new AccountStore(root);await store.initialize({claude:join(root,"claude"),codex:join(root,"codex")});
 await store.change(r=>{r.integration.enabled=true;});
 const target=await store.add("codex","Second");
 let busy=true,reloads=0;
 const service=new SwitchService({store,
  inspect:async()=>({provider:"codex",busy,archived:false}),
  checkAccount:async()=>({authStatus:"ready"}),
  reload:async(id)=>{reloads++;const b=(await store.read()).bindings.find(b=>b.agentId===id)!;
    await atomicWrite(join(root,"receipts",encodeURIComponent(id)+".json"),JSON.stringify({accountId:b.launchAccountId,launchToken:b.launchToken,pid:1,at:new Date().toISOString()}));},
 });
 return {store,service,target,setBusy:(v:boolean)=>{busy=v;},reloads:()=>reloads};
}

it("prepares while streaming and reloads only after explicit apply when idle",async()=>{
 const f=await fixture();await f.service.prepare("agent-1",f.target.id);
 await expect(f.service.apply("agent-1")).rejects.toThrow(/response/);
 expect(f.reloads()).toBe(0);
 expect((await f.store.snapshot()).bindings[0]?.currentAccountId).toBe("system-codex");
 f.setBusy(false);
 const applied=await f.service.apply("agent-1");
 expect(applied.currentAccountId).toBe(f.target.id);expect(applied.pendingAccountId).toBeNull();expect(f.reloads()).toBe(1);
 expect((await f.store.read()).bindings[0].launchToken).toBeNull();
});

it("can select an account after Paseo changes the provider of the same chat",async()=>{
 const {store,service,target,setBusy}=await fixture();
 await store.prepare("same-chat","claude",null);
 setBusy(false);
 expect(await service.prepare("same-chat",target.id)).toMatchObject({
  provider:"codex",currentAccountId:"system-codex",pendingAccountId:target.id,
 });
 await expect(service.apply("same-chat",target.id)).resolves.toMatchObject({
  provider:"codex",currentAccountId:target.id,pendingAccountId:null,
 });
 expect((await store.read()).bindings).toHaveLength(1);
});

it("does not switch or bind new agents for a provider that integration does not include",async()=>{
 const f=await fixture();f.setBusy(false);
 await f.store.change(r=>{r.integration.providers=["claude"];r.defaults.codex=f.target.id;});
 await f.service.prepare("agent-1",f.target.id);
 await expect(f.service.apply("agent-1")).rejects.toThrow("Account switching is off for Codex");
 expect(f.reloads()).toBe(0);
 expect((await f.store.read()).bindings[0]).toMatchObject({currentAccountId:"system-codex",pendingAccountId:f.target.id,status:"ready",launchToken:null});
 await f.service.bindNewAgent("new-agent","codex");
 expect((await f.store.read()).bindings.some(b=>b.agentId==="new-agent")).toBe(false);
});

function deferred() {
 let resolve!:()=>void;
 const promise=new Promise<void>(done=>{resolve=done;});
 return{promise,resolve};
}
async function writeReceipt(store:AccountStore,agentId:string,overrides:Record<string,unknown>={}) {
 const binding=(await store.read()).bindings.find(b=>b.agentId===agentId)!;
 await atomicWrite(join(store.root,"receipts",encodeURIComponent(agentId)+".json"),JSON.stringify({accountId:binding.launchAccountId,launchToken:binding.launchToken,pid:1,at:new Date().toISOString(),...overrides}));
}
function makeService(store:AccountStore,overrides:Partial<Omit<SwitchDependencies,"store">>={}) {
 return new SwitchService({store,inspect:async()=>({provider:"codex",busy:false,archived:false}),checkAccount:async()=>({authStatus:"ready"}),reload:id=>writeReceipt(store,id),receiptTimeoutMs:300,...overrides});
}

it("keeps a switch pending through inaccessible credentials and applies it after recovery",async()=>{
 const {store,target}=await fixture();
 let available=false;
 const reload=vi.fn(async(id:string)=>writeReceipt(store,id));
 const service=makeService(store,{checkAccount:async()=>({authStatus:available?"ready":"error"}),reload});
 await service.prepare("recovering-agent",target.id);
 await expect(service.apply("recovering-agent",target.id)).rejects.toThrow("Cannot verify");
 expect(reload).not.toHaveBeenCalled();
 expect((await store.snapshot()).bindings[0]).toMatchObject({currentAccountId:"system-codex",pendingAccountId:target.id});
 available=true;
 await expect(service.apply("recovering-agent",target.id)).resolves.toMatchObject({currentAccountId:target.id,pendingAccountId:null});
 expect(reload).toHaveBeenCalledOnce();
});

it("waits for a receipt from a provider CLI that starts after reload returns",async()=>{
 const {store,target}=await fixture();let started:Promise<void>|undefined;
 // The receipt lands 150 ms after reload returns; the margin must survive a slow CI runner.
 const service=makeService(store,{receiptTimeoutMs:3000,reload:async id=>{started=new Promise(done=>setTimeout(done,150)).then(()=>writeReceipt(store,id));}});
 await service.prepare("lazy-agent",target.id);
 expect(await service.apply("lazy-agent")).toMatchObject({currentAccountId:target.id,pendingAccountId:null,status:"ready"});
 await started;
});

it("fails when no provider CLI confirms the launch",async()=>{
 const {store,target}=await fixture();
 const service=makeService(store,{reload:async()=>{}});
 await service.prepare("silent-agent",target.id);
 await expect(service.apply("silent-agent")).rejects.toThrow("did not confirm");
 expect((await store.snapshot()).bindings[0]).toMatchObject({currentAccountId:null,pendingAccountId:target.id,status:"error"});
});

it("confirms the previous account with a fresh receipt after a failed reload",async()=>{
 const {store,target}=await fixture();let attempts=0;
 const launches:{accountId:string|null;token:string|null;current:string|null}[]=[];
 const service=makeService(store,{reload:async id=>{
  const binding=(await store.read()).bindings.find(b=>b.agentId===id)!;
  launches.push({accountId:binding.launchAccountId,token:binding.launchToken,current:binding.currentAccountId});
  if(++attempts===1)throw new Error("Native reload failed");
  await writeReceipt(store,id);
 }});
 await service.prepare("agent/rollback",target.id);
 await expect(service.apply("agent/rollback")).rejects.toThrow("Native reload failed");
 const binding=(await store.snapshot()).bindings[0];
 expect(binding).toMatchObject({currentAccountId:"system-codex",pendingAccountId:target.id,status:"error"});
 expect(binding.error).toContain("restored");
 expect(launches.map(launch=>launch.accountId)).toEqual([target.id,"system-codex"]);
 expect(launches[1].current).toBeNull();
 expect(launches[0].token).toBeTruthy();expect(launches[1].token).toBeTruthy();expect(launches[1].token).not.toBe(launches[0].token);
 expect((await store.read()).bindings[0].launchToken).toBeNull();
});

it.each(["failed reload","stale receipt"] as const)("keeps the running account unknown when rollback has %s",async failure=>{
 const {store,target}=await fixture();let attempts=0;let failedToken:string|null=null;
 const service=makeService(store,{reload:async id=>{
  attempts++;
  if(attempts===1){failedToken=(await store.read()).bindings[0].launchToken;throw new Error("Initial reload failed");}
  if(failure==="failed reload")throw new Error("Rollback failed");
  await writeReceipt(store,id,{launchToken:failedToken});
 }});
 await service.prepare("agent-unknown",target.id);
 await expect(service.apply("agent-unknown")).rejects.toThrow("Initial reload failed");
 expect(attempts).toBe(2);
 const binding=(await store.snapshot()).bindings[0];
 expect(binding).toMatchObject({currentAccountId:null,pendingAccountId:target.id,status:"error"});
 expect(binding.error).toContain("not confirmed");expect(binding.error).not.toContain("restored");
 expect((await store.read()).bindings[0].launchToken).toBeNull();
 await service.prepare("agent-unknown",target.id);
 expect((await store.read()).bindings[0]).toMatchObject({currentAccountId:null,launchToken:null});
});

it("preserves a newer selection that arrives before the switch claims its launch",async()=>{
 const {store,target}=await fixture(),newer=await store.add("codex","Newer choice");
 const checked=deferred(),continueCheck=deferred(),reload=vi.fn(async()=>{});
 const service=makeService(store,{checkAccount:async()=>{checked.resolve();await continueCheck.promise;return{authStatus:"ready"};},reload});
 await service.prepare("agent-stale",target.id);
 const outcome=service.apply("agent-stale").then(()=>null,error=>error as Error);
 await checked.promise;
 await store.prepare("agent-stale","codex",newer.id);
 continueCheck.resolve();
 expect(await outcome).toBeInstanceOf(Error);expect((await outcome)?.message).toContain("changed");
 expect(reload).not.toHaveBeenCalled();
 expect((await store.read()).bindings[0]).toMatchObject({currentAccountId:"system-codex",pendingAccountId:newer.id,launchAccountId:"system-codex",launchToken:null,status:"ready",error:null});
});

it("shares an applying lock between services until the first operation finishes",async()=>{
 const {store,target}=await fixture(),applying=new Set<string>();
 const checked=deferred(),continueCheck=deferred(),reload=vi.fn((id:string)=>writeReceipt(store,id));
 const first=makeService(store,{applying,checkAccount:async()=>{checked.resolve();await continueCheck.promise;return{authStatus:"ready"};},reload});
 const second=makeService(store,{applying,reload});
 await first.prepare("shared-agent",target.id);
 const result=first.apply("shared-agent");
 await checked.promise;
 await expect(second.apply("shared-agent")).rejects.toThrow("already in progress");
 await expect(second.prepare("shared-agent","system-codex")).rejects.toThrow("already in progress");
 expect(reload).not.toHaveBeenCalled();expect(applying.has("shared-agent")).toBe(true);
 continueCheck.resolve();
 expect((await result).currentAccountId).toBe(target.id);expect(reload).toHaveBeenCalledTimes(1);expect(applying.size).toBe(0);
 expect((await second.prepare("shared-agent","system-codex")).pendingAccountId).toBe("system-codex");
});

it.each(["before preflight","during preflight"] as const)("blocks an account with an active login token %s",async timing=>{
 const {store,target}=await fixture();const reload=vi.fn(async()=>{}),checkAccount=vi.fn(async()=>{
  if(timing==="during preflight")await store.change(registry=>{registry.accounts.find(account=>account.id===target.id)!.loginToken="login-in-progress";});
  return{authStatus:"ready"};
 });
 const service=makeService(store,{reload,checkAccount});await service.prepare("login-agent",target.id);
 if(timing==="before preflight")await store.change(registry=>{registry.accounts.find(account=>account.id===target.id)!.loginToken="login-in-progress";});
 await expect(service.apply("login-agent")).rejects.toThrow(/sign(?:ing)?[ -]in/i);
 expect(reload).not.toHaveBeenCalled();expect(checkAccount).toHaveBeenCalledTimes(timing==="before preflight"?0:1);
 expect((await store.read()).bindings[0]).toMatchObject({currentAccountId:"system-codex",pendingAccountId:target.id,launchAccountId:"system-codex",launchToken:null,status:"ready"});
});

it("keeps a default binding unconfirmed until a matching receipt and a successful native start",async()=>{
 const {store,target}=await fixture();await store.change(registry=>{registry.defaults.codex=target.id;registry.commands = { cursor: null,claude:[process.execPath],codex:[process.execPath]};});
 const service=makeService(store);await service.bindNewAgent("default/agent","codex");
 const before=(await store.read()).bindings[0];
 expect(before).toMatchObject({currentAccountId:null,pendingAccountId:null,launchAccountId:target.id});expect(before.launchToken).toBeTruthy();
 // Closing immediately suppresses the controller's quota worker; all SDK calls
 // below use this fixture and never contact a daemon or a provider CLI.
 const controller=new AccountController(store.root);await controller.close();await controller.ready;
 let status="initializing";
 const paseo={
  config:{get:async()=>({config:{providers:{
   claude:{command:[join(store.root,"bin","claude-launcher")],env:{CLAUDE_CONFIG_DIR:join(store.root,"claude")}},
   codex:{command:[join(store.root,"bin","codex-launcher")],env:{CODEX_HOME:join(store.root,"codex")}},
  }}})},
  agents:{ref:()=>({refresh:async()=>({agent:{status}})})},
 } as unknown as PaseoApi;
 try{
  expect((await controller.snapshot(paseo)).bindings[0].currentAccountId).toBeNull();
  await writeReceipt(store,"default/agent",{launchToken:"old-token"});
  status="idle";expect((await controller.snapshot(paseo)).bindings[0].currentAccountId).toBeNull();
  await writeReceipt(store,"default/agent",{accountId:"system-codex"});
  expect((await controller.snapshot(paseo)).bindings[0].currentAccountId).toBeNull();
  await writeReceipt(store,"default/agent");
  status="initializing";expect((await controller.snapshot(paseo)).bindings[0].currentAccountId).toBeNull();
  status="idle";expect((await controller.snapshot(paseo)).bindings[0].currentAccountId).toBe(target.id);
 }finally{await controller.close();}
});

it.each(["needs_auth","unknown","error"])("rejects a new default session when the official auth probe returns %s",async authStatus=>{
 const {store,target}=await fixture();await store.change(r=>{r.defaults.codex=target.id;});
 const checkAccount=vi.fn(async()=>({authStatus}));
 const service=makeService(store,{checkAccount});
 await expect(service.bindNewAgent("not-started","codex")).rejects.toThrow(/requires authentication/);
 expect(checkAccount).toHaveBeenCalledWith(target.id);
 expect((await store.read()).bindings).toEqual([]);
});

it("does not bind an unprobed replacement default chosen during the first account's probe",async()=>{
 const {store,target}=await fixture(),other=await store.add("codex","Replacement");
 await store.change(r=>{r.defaults.codex=target.id;});
 const service=makeService(store,{checkAccount:async()=>{await store.change(r=>{r.defaults.codex=other.id;});return{authStatus:"ready"};}});
 await expect(service.bindNewAgent("racing-default","codex")).rejects.toThrow(/changed/);
 expect((await store.read()).bindings).toEqual([]);
 expect((await store.read()).defaults.codex).toBe(other.id);
});

describe("a new agent's account when the default would fail",()=>{
 const later=new Date(Date.now()+3_600_000).toISOString();
 const snapshot=(accountId:string,usedPercent:number,models?:string[])=>({accountId,provider:"codex" as const,status:"ok" as const,plan:null,
  windows:[{id:"primary",label:"5 hours",usedPercent,windowDurationMins:300,resetsAt:later,scope:"account" as const}],models,fetchedAt:later,checkedAt:later,nextRetryAt:null,error:null});
 async function pool(){
  const {store,target}=await fixture(),spare=await store.add("codex","Spare");
  await store.change(r=>{r.defaults.codex=target.id;for(const a of r.accounts)a.authStatus="ready";});
  return {store,target,spare};
 }
 const launched=async(store:AccountStore,agentId:string)=>(await store.read()).bindings.find(b=>b.agentId===agentId)?.launchAccountId;
 it("starts on the account with the most room when the default's limit is used up",async()=>{
  const {store,target,spare}=await pool();
  const service=makeService(store,{usage:async()=>[snapshot(target.id,100),snapshot("system-codex",70),snapshot(spare.id,20)]});
  await expect(service.bindNewAgent("after-limit","codex")).resolves.toEqual({accountId:spare.id,defaultId:target.id,reason:"exhausted"});
  expect(await launched(store,"after-limit")).toBe(spare.id);
 });
 it("starts on an account whose plan offers the agent's model",async()=>{
  const {store,target,spare}=await pool();
  const service=makeService(store,{usage:async()=>[snapshot(target.id,0,["gpt-6-luna"]),snapshot("system-codex",0,["gpt-6-luna"]),snapshot(spare.id,50,["gpt-6.1-sol"])]});
  await expect(service.bindNewAgent("paid-model","codex","gpt-6.1-sol")).resolves.toMatchObject({accountId:spare.id,reason:"model"});
  expect(await launched(store,"paid-model")).toBe(spare.id);
 });
 it("keeps the default while nothing shows it would fail",async()=>{
  const {store,target,spare}=await pool();
  const service=makeService(store,{usage:async()=>[snapshot(target.id,90),snapshot(spare.id,0)]});
  await expect(service.bindNewAgent("healthy","codex","gpt-6.1-sol")).resolves.toEqual({accountId:target.id,defaultId:target.id,reason:null});
  expect(await launched(store,"healthy")).toBe(target.id);
 });
 it("moves on to the next account when the default's sign-in probe fails",async()=>{
  const {store,target}=await pool();
  const checkAccount=vi.fn(async(id:string)=>({authStatus:id===target.id?"needs_auth":"ready"}));
  await expect(makeService(store,{checkAccount}).bindNewAgent("signed-out-default","codex")).resolves.toMatchObject({reason:"sign-in"});
  expect(await launched(store,"signed-out-default")).not.toBe(target.id);
  expect(checkAccount.mock.calls[0][0]).toBe(target.id);
 });
 it("does not call a default that could not be checked one that needs sign-in",async()=>{
  const {store,target}=await pool();
  const checkAccount=vi.fn(async(id:string)=>({authStatus:id===target.id?"error":"ready"}));
  await expect(makeService(store,{checkAccount}).bindNewAgent("unchecked-default","codex")).resolves.toMatchObject({reason:"unverified"});
 });
 it("keeps a used-up default when fallback is off for its provider, as in 0.6.0",async()=>{
  const {store,target,spare}=await pool();
  await store.change(r=>{r.fallback.codex=false;});
  const checkAccount=vi.fn(async(_id:string)=>({authStatus:"ready"}));
  const service=makeService(store,{checkAccount,usage:async()=>[snapshot(target.id,100),snapshot(spare.id,0)]});
  await expect(service.bindNewAgent("pinned","codex")).resolves.toEqual({accountId:target.id,defaultId:target.id,reason:null});
  expect(checkAccount.mock.calls.map(([id])=>id)).toEqual([target.id]);
 });
 it("still requires sign-in on a pinned default instead of moving the agent",async()=>{
  const {store,target}=await pool();
  await store.change(r=>{r.fallback.codex=false;});
  const service=makeService(store,{checkAccount:async(id:string)=>({authStatus:id===target.id?"needs_auth":"ready"})});
  await expect(service.bindNewAgent("pinned-signed-out","codex")).rejects.toThrow(/requires authentication/);
 });
 it("falls back to the default when every account is used up, as before",async()=>{
  const {store,target,spare}=await pool();
  const service=makeService(store,{usage:async()=>[snapshot(target.id,100),snapshot("system-codex",100),snapshot(spare.id,100)]});
  await service.bindNewAgent("all-out","codex");
  expect(await launched(store,"all-out")).toBe(target.id);
 });
});

it("applies only the account the caller selected when another client changed the selection meanwhile",async()=>{
 const f=await fixture();f.setBusy(false);
 const other=await f.store.add("codex","Personal");
 await f.service.prepare("raced",f.target.id);
 await f.service.prepare("raced",other.id);
 await expect(f.service.apply("raced",f.target.id)).rejects.toThrow(/selection changed/);
 expect(f.reloads()).toBe(0);
 expect((await f.store.read()).bindings.find(b=>b.agentId==="raced")).toMatchObject({pendingAccountId:other.id,status:"ready"});
 await expect(f.service.apply("raced",other.id)).resolves.toMatchObject({currentAccountId:other.id});
});

describe("a switch the user did not select in the switcher",()=>{
 // The failover row's button and the automatic switch select and apply in one step.
 it("selects and applies the account in one step",async()=>{
  const {store,target}=await fixture();
  await expect(makeService(store).switchTo("one-step",target.id)).resolves.toMatchObject({currentAccountId:target.id,pendingAccountId:null,status:"ready"});
 });
 it("leaves no binding behind for an agent that had none when the switch is refused",async()=>{
  const {store,target}=await fixture();
  const service=makeService(store,{inspect:async()=>({provider:"codex",busy:true,archived:false})});
  await expect(service.switchTo("unbound",target.id)).rejects.toThrow("Wait for the agent to finish its response.");
  expect((await store.read()).bindings).toEqual([]);
 });
 it("puts the user's own selection back when the switch is refused before it starts",async()=>{
  const {store,target}=await fixture(),chosen=await store.add("codex","Chosen");
  await makeService(store).prepare("selected",chosen.id);
  await store.change(r=>{r.bindings[0].error="An earlier switch failed.";});
  const before=(await store.read()).bindings[0];
  const reload=vi.fn(async()=>{});
  const service=makeService(store,{reload,inspect:async()=>({provider:"codex",busy:true,archived:false})});
  await expect(service.switchTo("selected",target.id)).rejects.toThrow("Wait for the agent to finish its response.");
  expect(reload).not.toHaveBeenCalled();
  expect((await store.read()).bindings[0]).toEqual(before);
  // Nothing was selected before: nothing stays selected.
  await store.change(r=>{r.bindings[0].pendingAccountId=null;r.bindings[0].error=null;});
  await expect(service.switchTo("selected",target.id)).rejects.toThrow("Wait for the agent to finish its response.");
  expect((await store.read()).bindings[0]).toMatchObject({currentAccountId:"system-codex",pendingAccountId:null,status:"ready",error:null});
 });
 it("leaves a selection another client made meanwhile alone",async()=>{
  const {store,target}=await fixture(),other=await store.add("codex","Other client");
  const service=makeService(store,{checkAccount:async()=>{await store.prepare("raced","codex",other.id);return{authStatus:"ready"};}});
  await expect(service.switchTo("raced",target.id)).rejects.toThrow(/selection changed/);
  expect((await store.read()).bindings[0]).toMatchObject({pendingAccountId:other.id,status:"ready"});
 });
 it("rolls back as Apply does once the binding has started switching",async()=>{
  const {store,target}=await fixture();
  await expect(makeService(store,{reload:async()=>{}}).switchTo("silent",target.id)).rejects.toThrow("did not confirm");
  expect((await store.read()).bindings[0]).toMatchObject({currentAccountId:null,pendingAccountId:target.id,status:"error"});
 });
});

describe("what a failed switch may show",()=>{
 it("marks the service's own refusals, which are written for the user",async()=>{
  const {store,target}=await fixture();
  const busy=makeService(store,{inspect:async()=>({provider:"codex",busy:true,archived:false})});
  await busy.prepare("refused",target.id);
  await expect(busy.apply("refused")).rejects.toBeInstanceOf(SwitchRefusal);
  await expect(makeService(store,{reload:async()=>{}}).switchTo("unconfirmed",target.id)).rejects.toBeInstanceOf(SwitchRefusal);
 });
 it("passes any other failure on unmarked",async()=>{
  const {store,target}=await fixture();
  const raw=Object.assign(new Error("EACCES: permission denied, open '/Users/me/.paseo/config.json'"),{code:"EACCES"});
  const failure=makeService(store,{reload:async()=>{throw raw;}}).switchTo("raw",target.id);
  await expect(failure).rejects.toBe(raw);
  await expect(failure).rejects.not.toBeInstanceOf(SwitchRefusal);
 });
});

describe("an account named when the agent is created",()=>{
 const later=new Date(Date.now()+3_600_000).toISOString();
 const usedUp=(accountId:string)=>({accountId,provider:"codex" as const,status:"ok" as const,plan:null,
  windows:[{id:"primary",label:"5 hours",usedPercent:100,windowDurationMins:300,resetsAt:later,scope:"account" as const}],fetchedAt:later,checkedAt:later,nextRetryAt:null,error:null});
 async function named(){
  const {store,target}=await fixture(),third=await store.add("codex","Third");
  await store.change(r=>{r.defaults.codex=target.id;});
  return {store,target,third};
 }
 const launched=async(store:AccountStore,agentId:string)=>(await store.read()).bindings.find(b=>b.agentId===agentId);
 it("binds that account instead of the default, by name or by ID, and probes only that account",async()=>{
  const {store,target,third}=await named(),checkAccount=vi.fn(async()=>({authStatus:"ready"}));
  const service=makeService(store,{checkAccount});
  await expect(service.bindNewAgent("by-name","codex",null,"Third")).resolves.toEqual({accountId:third.id,defaultId:target.id,reason:"requested"});
  await expect(service.bindNewAgent("by-id","codex",null,third.id)).resolves.toEqual({accountId:third.id,defaultId:target.id,reason:"requested"});
  expect(checkAccount.mock.calls).toEqual([[third.id],[third.id]]);
  const binding=await launched(store,"by-name");
  expect(binding).toMatchObject({launchAccountId:third.id,currentAccountId:null,pendingAccountId:null,status:"ready"});
  expect(binding?.launchToken).toBeTruthy();
 });
 it("starts there even when its limit is used up, since the caller chose it",async()=>{
  const {store,third}=await named(),service=makeService(store,{usage:async()=>[usedUp(third.id)]});
  await expect(service.bindNewAgent("chosen","codex",null,"Third")).resolves.toMatchObject({accountId:third.id,reason:"requested"});
 });
 it("gives no reason when the named account is the default, and binds it while no default is set",async()=>{
  const {store,target,third}=await named(),service=makeService(store);
  await expect(service.bindNewAgent("default","codex",null,"Second")).resolves.toEqual({accountId:target.id,defaultId:target.id,reason:null});
  await store.change(r=>{r.defaults.codex=null;});
  await expect(service.bindNewAgent("no-default","codex",null,"Third")).resolves.toEqual({accountId:third.id,defaultId:null,reason:"requested"});
 });
 it.each([
  ["an unknown name","Nobody",/No Codex account is named Nobody/],
  ["another provider's account","Claude only",/No Codex account is named Claude only/],
  ["a name two accounts share","Twin",/More than one Codex account is named Twin; name it by its ID/],
 ])("refuses %s without binding anything",async(_case,requested,message)=>{
  const {store}=await named();await store.add("claude","Claude only");await store.add("codex","Twin");await store.add("codex","Twin");
  await expect(makeService(store).bindNewAgent("refused","codex",null,requested)).rejects.toThrow(message);
  expect((await store.read()).bindings).toEqual([]);
 });
 it("still binds one of two accounts sharing a name by its ID",async()=>{
  const {store}=await named(),twin=await store.add("codex","Twin");await store.add("codex","Twin");
  await expect(makeService(store).bindNewAgent("by-id","codex",null,twin.id)).resolves.toMatchObject({accountId:twin.id});
 });
 it("refuses an account whose sign-in is in progress",async()=>{
  const {store,third}=await named();await store.change(r=>{r.accounts.find(a=>a.id===third.id)!.loginToken="login-in-progress";});
  const checkAccount=vi.fn(async()=>({authStatus:"ready"}));
  await expect(makeService(store,{checkAccount}).bindNewAgent("signing-in","codex",null,"Third")).rejects.toThrow(/Sign-in to Third is still in progress/);
  expect(checkAccount).not.toHaveBeenCalled();expect((await store.read()).bindings).toEqual([]);
 });
 it("refuses a sign-in that starts while the account is probed",async()=>{
  const {store,third}=await named();
  const checkAccount=async()=>{await store.change(r=>{r.accounts.find(a=>a.id===third.id)!.loginToken="login-in-progress";});return{authStatus:"ready"};};
  await expect(makeService(store,{checkAccount}).bindNewAgent("racing","codex",null,"Third")).rejects.toThrow(/still in progress/);
  expect((await store.read()).bindings).toEqual([]);
 });
 it.each(["needs_auth","unknown","error"])("refuses the account when the official auth probe returns %s, without trying another",async authStatus=>{
  const {store,third}=await named(),checkAccount=vi.fn(async()=>({authStatus}));
  await expect(makeService(store,{checkAccount}).bindNewAgent("unready","codex",null,"Third")).rejects.toThrow(/Third requires authentication/);
  expect(checkAccount.mock.calls).toEqual([[third.id]]);expect((await store.read()).bindings).toEqual([]);
 });
 it("refuses another account under Always use the default, without probing it",async()=>{
  const {store,third}=await named(),checkAccount=vi.fn(async()=>({authStatus:"ready"}));
  await store.change(r=>{r.fallback.codex=false;});
  await expect(makeService(store,{checkAccount}).bindNewAgent("held","codex",null,third.id)).rejects.toThrow("Codex always uses its default account, so the agent cannot start on Third. Choose Start on another account in Accounts to allow it.");
  expect(checkAccount).not.toHaveBeenCalled();expect((await store.read()).bindings).toEqual([]);
 });
 it("refuses when Always use the default is chosen while the account is probed",async()=>{
  const {store}=await named();
  const checkAccount=async()=>{await store.change(r=>{r.fallback.codex=false;});return{authStatus:"ready"};};
  await expect(makeService(store,{checkAccount}).bindNewAgent("racing","codex",null,"Third")).rejects.toThrow(/always uses its default account/);
  expect((await store.read()).bindings).toEqual([]);
 });
 it("accepts the default itself under Always use the default",async()=>{
  const {store,target}=await named();await store.change(r=>{r.fallback.codex=false;});
  await expect(makeService(store).bindNewAgent("default","codex",null,"Second")).resolves.toEqual({accountId:target.id,defaultId:target.id,reason:null});
 });
 it("has no default to keep when none is set",async()=>{
  const {store,third}=await named();await store.change(r=>{r.fallback.codex=false;r.defaults.codex=null;});
  await expect(makeService(store).bindNewAgent("no-default","codex",null,"Third")).resolves.toEqual({accountId:third.id,defaultId:null,reason:"requested"});
 });
 it("refuses while account switching is off for the provider, or off entirely",async()=>{
  const {store}=await named(),service=makeService(store);
  await store.change(r=>{r.integration.providers=["claude"];});
  await expect(service.bindNewAgent("off-for-codex","codex",null,"Third")).rejects.toThrow("Account switching is off for Codex, so the agent cannot start on Third.");
  await store.change(r=>{r.integration.providers=["claude","codex"];r.integration.enabled=false;});
  await expect(service.bindNewAgent("off","codex",null,"Third")).rejects.toThrow(/Account switching is off for Codex/);
  expect((await store.read()).bindings).toEqual([]);
 });
 it("leaves an agent that already has a binding as it is",async()=>{
  const {store,target}=await named(),service=makeService(store);
  await service.bindNewAgent("bound","codex");
  await expect(service.bindNewAgent("bound","codex",null,"Third")).resolves.toBeUndefined();
  expect((await launched(store,"bound"))?.launchAccountId).toBe(target.id);
 });
});

describe("API key fallback and returnTo bookkeeping",()=>{
 const later=new Date(Date.now()+3_600_000).toISOString();
 const usedUp=(accountId:string)=>({accountId,provider:"claude" as const,status:"ok" as const,plan:null,
  windows:[{id:"primary",label:"5 hours",usedPercent:100,windowDurationMins:300,resetsAt:later,scope:"account" as const}],fetchedAt:later,checkedAt:later,nextRetryAt:null,error:null});
 async function keyPool(){
  const {store}=await fixture();
  const a=await store.add("claude","Work");
  const b=await store.add("claude","Personal");
  const k=await store.add("claude","Backup","apiKey");
  const k2=await store.add("claude","Backup 2","apiKey");
  await store.change(r=>{
   r.defaults.claude=a.id;
   r.keyFallback.claude=true;
   for(const account of r.accounts)account.authStatus="ready";
  });
  const binding=async(agentId:string)=>(await store.read()).bindings.find(item=>item.agentId===agentId);
  const service=(overrides:Partial<Omit<SwitchDependencies,"store">>={})=>
   makeService(store,{inspect:async()=>({provider:"claude",busy:false,archived:false}),usage:async()=>[usedUp("system-claude"),usedUp(a.id),usedUp(b.id)],...overrides});
  return {store,a,b,k,k2,binding,service};
 }

 it("starts a new agent on a key when every subscription ran out, and remembers the default to return to",async()=>{
  const {a,k,binding,service}=await keyPool();
  const bound=await service().bindNewAgent("agent-1","claude");
  expect(bound).toMatchObject({accountId:k.id,defaultId:a.id,reason:"key"});
  expect(await binding("agent-1")).toMatchObject({launchAccountId:k.id,returnTo:a.id});
 });

 it("does not start on a key when keyFallback or fallback is off",async()=>{
  const {store,a,binding,service}=await keyPool();
  await store.change(r=>{r.keyFallback.claude=false;});
  expect(await service().bindNewAgent("key-off","claude")).toEqual({accountId:a.id,defaultId:a.id,reason:null});
  expect(await binding("key-off")).toMatchObject({launchAccountId:a.id,returnTo:null});
  await store.change(r=>{r.keyFallback.claude=true;r.fallback.claude=false;});
  expect(await service().bindNewAgent("fallback-off","claude")).toEqual({accountId:a.id,defaultId:a.id,reason:null});
  expect(await binding("fallback-off")).toMatchObject({launchAccountId:a.id,returnTo:null});
 });

 it("does not start on a key whose check fails",async()=>{
  const {a,k,k2,binding,service}=await keyPool();
  const checkAccount=vi.fn(async(id:string)=>({authStatus:id===k.id||id===k2.id?"error":"ready"}));
  expect((await service({checkAccount}).bindNewAgent("agent-1","claude"))?.accountId).toBe(a.id);
  expect(checkAccount.mock.calls.map(([id])=>id)).toEqual([k.id,k2.id,a.id]);
  expect(await binding("agent-1")).toMatchObject({launchAccountId:a.id,returnTo:null});
 });

 it("retries an API key in error state during bindNewAgent and uses it if ready or falls through to default if still error",async()=>{
  const {store,a,k,k2,binding,service}=await keyPool();
  await store.change(r=>{
   r.accounts.find(acc=>acc.id===k.id)!.authStatus="error";
   r.accounts=r.accounts.filter(acc=>acc.id!==k2.id);
  });
  const readySvc=service({checkAccount:async()=>({authStatus:"ready"})});
  await expect(readySvc.bindNewAgent("agent-recovered","claude")).resolves.toEqual({accountId:k.id,defaultId:a.id,reason:"key"});
  expect(await binding("agent-recovered")).toMatchObject({launchAccountId:k.id,returnTo:a.id});

  const stillErrorSvc=service({checkAccount:async id=>({authStatus:id===k.id?"error":"ready"})});
  await expect(stillErrorSvc.bindNewAgent("agent-still-err","claude")).resolves.toEqual({accountId:a.id,defaultId:a.id,reason:null});
  expect(await binding("agent-still-err")).toMatchObject({launchAccountId:a.id,returnTo:null});
 });

 it("records where a failover to a key came from, preserves it across key switches, and clears it on any user switch",async()=>{
  const {store,a,b,k,k2,binding,service}=await keyPool();
  const svc=service();
  await svc.prepare("agent-1",a.id);
  await svc.apply("agent-1",a.id);
  await svc.switchTo("agent-1",k.id);
  expect((await binding("agent-1"))?.returnTo).toBe(a.id);
  // Switching from one key to another keeps the subscription it originally came from.
  await svc.switchTo("agent-1",k2.id);
  expect((await binding("agent-1"))?.returnTo).toBe(a.id);
  // A user's Apply clears returnTo.
  await svc.prepare("agent-1",b.id);
  await svc.apply("agent-1",b.id);
  expect((await binding("agent-1"))?.returnTo).toBeNull();
  // A user's Apply onto a key also clears returnTo.
  await svc.switchTo("agent-1",k.id);
  expect((await binding("agent-1"))?.returnTo).toBe(b.id);
  await svc.prepare("agent-1",k2.id);
  await svc.apply("agent-1",k2.id);
  expect((await binding("agent-1"))?.returnTo).toBeNull();
  // Returning via switchTo to a subscription clears returnTo.
  await store.change(r=>{r.bindings.find(item=>item.agentId==="agent-1")!.returnTo=b.id;});
  await svc.switchTo("agent-1",a.id);
  expect((await binding("agent-1"))?.returnTo).toBeNull();
  // An unbound agent failing over to a key records the system subscription it ran on.
  await svc.switchTo("unbound-agent",k.id);
  expect(await binding("unbound-agent")).toMatchObject({currentAccountId:k.id,returnTo:"system-claude"});
 });

 it("keeps an agent named onto a key at creation off the return list",async()=>{
  const {a,k,binding,service}=await keyPool();
  expect(await service().bindNewAgent("agent-2","claude",null,"Backup")).toEqual({accountId:k.id,defaultId:a.id,reason:"requested"});
  expect((await binding("agent-2"))?.returnTo).toBeNull();
 });

 it("leaves the previous returnTo intact when switchTo(key) is refused before switching starts",async()=>{
  const {a,k,k2,binding,service}=await keyPool();
  const svc=service();
  await svc.prepare("agent-1",a.id);
  await svc.apply("agent-1",a.id);
  await svc.switchTo("agent-1",k.id);
  expect((await binding("agent-1"))?.returnTo).toBe(a.id);
  const busy=service({inspect:async()=>({provider:"claude",busy:true,archived:false})});
  await expect(busy.switchTo("agent-1",k2.id)).rejects.toThrow("Wait for the agent to finish its response.");
  expect(await binding("agent-1")).toMatchObject({currentAccountId:k.id,pendingAccountId:null,status:"ready",returnTo:a.id});
 });

 it("refuses switchTo with expected when the owner prepared a manual choice or moved the agent",async()=>{
  const {a,b,k,binding,service}=await keyPool();
  const svc=service();
  await svc.prepare("agent-1",a.id);
  await svc.apply("agent-1",a.id);
  await svc.switchTo("agent-1",k.id);
  const snapshot=(await binding("agent-1"))!;
  const expected={status:snapshot.status,currentAccountId:snapshot.currentAccountId,launchAccountId:snapshot.launchAccountId,pendingAccountId:snapshot.pendingAccountId,returnTo:snapshot.returnTo};

  // Owner prepares a manual choice after the snapshot was taken.
  await svc.prepare("agent-1",b.id);
  await expect(svc.switchTo("agent-1",a.id,expected)).rejects.toThrow("The agent's account changed; nothing was moved.");
  await expect(svc.switchTo("agent-1",a.id,expected)).rejects.toBeInstanceOf(SwitchRefusal);
  expect(await binding("agent-1")).toMatchObject({currentAccountId:k.id,pendingAccountId:b.id,status:"ready",returnTo:a.id});

  // Owner applies the manual move to b after the snapshot was taken.
  await svc.apply("agent-1",b.id);
  await expect(svc.switchTo("agent-1",a.id,expected)).rejects.toThrow("The agent's account changed; nothing was moved.");
  expect(await binding("agent-1")).toMatchObject({currentAccountId:b.id,pendingAccountId:null,status:"ready",returnTo:null});
 });

 it("binds a new agent to the default with returnTo null when key opt-in is turned off during the key check",async()=>{
  const {store,a,k,binding,service}=await keyPool();
  const log=vi.spyOn(console,"log").mockImplementation(()=>{});
  try{
   const flipKeyFallback=service({checkAccount:async id=>{
    if(id===k.id)await store.change(r=>{r.keyFallback.claude=false;});
    return {authStatus:"ready"};
   }});
   await expect(flipKeyFallback.bindNewAgent("agent-opt-off","claude")).resolves.toEqual({accountId:a.id,defaultId:a.id,reason:"exhausted"});
   expect(await binding("agent-opt-off")).toMatchObject({launchAccountId:a.id,returnTo:null});
   expect(log).toHaveBeenCalledTimes(1);

   log.mockClear();
   await store.change(r=>{r.keyFallback.claude=true;});
   const flipFallback=service({checkAccount:async id=>{
    if(id===k.id)await store.change(r=>{r.fallback.claude=false;});
    return {authStatus:"ready"};
   }});
   await expect(flipFallback.bindNewAgent("agent-fb-off","claude")).resolves.toEqual({accountId:a.id,defaultId:a.id,reason:"exhausted"});
   expect(await binding("agent-fb-off")).toMatchObject({launchAccountId:a.id,returnTo:null});
   expect(log).toHaveBeenCalledTimes(1);
  }finally{log.mockRestore();}
 });

 it("never binds a key for a provider without a default account",async()=>{
  const {store,k,binding,service}=await keyPool();
  await store.change(r=>{r.defaults.claude=null;});
  await expect(service().bindNewAgent("no-default","claude")).resolves.toBeUndefined();
  expect(await binding("no-default")).toBeUndefined();
  expect(k.id).toBeDefined();
 });

 it("refuses to start on the default when opt-in was turned off during the key check and the default itself is not ready",async()=>{
  const {store,a,k,binding,service}=await keyPool();
  const checked:string[]=[];
  const flip=service({checkAccount:async id=>{
   checked.push(id);
   if(id===k.id)await store.change(r=>{r.keyFallback.claude=false;});
   return {authStatus:id===a.id?"needs_auth":"ready"};
  }});
  await expect(flip.bindNewAgent("agent-refused","claude")).rejects.toThrow("The default account requires authentication. Sign in or select another default account.");
  expect(checked).toContain(a.id);
  expect(await binding("agent-refused")).toBeUndefined();
 });
});

it("never resolves a removed picker ID as someone else's account name", async () => {
  const { store, service } = await fixture();
  await store.add("codex", "old-id");
  await expect(service.bindNewAgent("new", "codex", null, { id: "old-id" })).rejects.toThrow(SwitchRefusal);
  expect((await store.read()).bindings).toEqual([]);
});

it("allows a recovered account to restart on itself only after explicit apply and idle",async()=>{
 const f=await fixture();
 f.setBusy(false);
 await f.service.prepare("agent-1",f.target.id);
 await f.service.apply("agent-1");
 expect((await f.service.prepare("agent-1",f.target.id)).pendingAccountId).toBeNull();
 await f.store.change(r=>{r.accounts.find(a=>a.id===f.target.id)!.profileRevision="00000000-0000-4000-8000-000000000001";});
 f.setBusy(true);
 expect((await f.service.prepare("agent-1",f.target.id)).pendingAccountId).toBe(f.target.id);
 await expect(f.service.apply("agent-1",f.target.id)).rejects.toThrow(/response/);
 expect(f.reloads()).toBe(1);
 f.setBusy(false);
 expect(await f.service.apply("agent-1",f.target.id)).toMatchObject({currentAccountId:f.target.id,pendingAccountId:null});
 expect(f.reloads()).toBe(2);
});
