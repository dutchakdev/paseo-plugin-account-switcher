import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { LoginSessions } from "../server/login";
import { AccountStore } from "../server/store";
import { AccountController } from "../server/controller";
import type { LoginProcessOptions } from "../server/login-process";

const boundaries=vi.hoisted(()=>({probe:vi.fn(),remove:vi.fn()}));
vi.mock("../server/auth",async original=>({...await original<typeof import("../server/auth")>(),probeAccount:boundaries.probe,removeAccountCredentials:boundaries.remove}));
vi.mock("../server/usage",async original=>({...await original<typeof import("../server/usage")>(),createUsageService:()=>({start:vi.fn(),close:vi.fn(async()=>{}),invalidate:vi.fn(),refresh:vi.fn(async()=>[]),list:vi.fn(async()=>[])})}));
const roots:string[]=[],closers:Array<()=>Promise<void>>=[];
beforeEach(()=>{boundaries.probe.mockReset().mockResolvedValue({identityKey:"fixture-account",email:"fixture@example.test",plan:"plus",authStatus:"ready"});});
afterEach(async()=>{await Promise.allSettled(closers.splice(0).map(close=>close()));await Promise.all(roots.splice(0).map(root=>rm(root,{recursive:true,force:true})));});

function transport(){
 const calls:LoginProcessOptions[]=[];
 const start=vi.fn(),write=vi.fn(),stop=vi.fn(async(code=1)=>{calls.at(-1)!.onExit(code,true);});
 const createProcess=vi.fn((options:LoginProcessOptions)=>{calls.push(options);return{ready:async()=>{},start,write,stop};});
 return{calls,start,write,stop,createProcess,data:(data:unknown)=>calls.at(-1)!.onData("stdout",typeof data==="string"?data:JSON.stringify(data)+"\n")};
}
async function fixture(provider:"claude"|"codex"="codex",timeoutMs?:number){
 const root=await mkdtemp(join(tmpdir(),"account-browser-login-"));roots.push(root);
 const store=new AccountStore(root);await store.initialize({claude:join(root,"source-claude"),codex:join(root,"source-codex")});
 await store.change(state=>{state.commands = { cursor: null,claude:[process.execPath],codex:[process.execPath]};});
 const account=await store.add(provider,"Fixture account");await mkdir(account.home,{recursive:true});
 const fake=transport(),finish=vi.fn(async()=>true),sessions=new LoginSessions({createProcess:fake.createProcess,timeoutMs,finish});closers.push(()=>sessions.close());
 await sessions.start(account,await store.read(),root,"attempt-one");
 return{root,store,account,fake,finish,sessions};
}
const claudeUrl="https://claude.com/cai/oauth/authorize?state=fixture-state&code_challenge=fixture-challenge&response_type=code";
const initialize={id:1,result:{userAgent:"fixture"}};
const device={id:2,result:{type:"chatgptDeviceCode",loginId:"native-one",verificationUrl:"https://auth.openai.com/codex/device",userCode:"ABCD-1234"}};
const done={method:"account/login/completed",params:{loginId:"native-one",success:true,error:null}};

it("keeps a split Claude URL private until its final delimiter and accepts only the matching full code",async()=>{
 const f=await fixture("claude");
 const prefix=claudeUrl.indexOf("challenge")+12;
 f.fake.data("If the browser did not open, visit: "+claudeUrl.slice(0,prefix));
 expect(f.sessions.status(f.account.id,"attempt-one")).toMatchObject({status:"starting",authorizationUrl:null});
 f.fake.data(claudeUrl.slice(prefix));
 expect(f.sessions.status(f.account.id,"attempt-one").authorizationUrl).toBeNull();
 f.fake.data("\nPaste code here if prompted > ");
 expect(f.sessions.status(f.account.id,"attempt-one")).toMatchObject({mode:"browser",status:"waiting",authorizationUrl:claudeUrl,canSubmitCode:true});
 expect(()=>f.sessions.submit(f.account.id,"old-attempt","auth-code#fixture-state")).toThrow(/no longer active/);
 expect(()=>f.sessions.submit(f.account.id,"attempt-one","auth-code#wrong-state")).toThrow(/complete sign-in code/);
 expect(()=>f.sessions.submit(f.account.id,"attempt-one","auth-code#fixture-state\nsecond-line")).toThrow();
 expect(f.sessions.submit(f.account.id,"attempt-one","auth-code#fixture-state").status).toBe("verifying");
 expect(f.fake.write).toHaveBeenCalledWith("auth-code#fixture-state\n");
 f.fake.calls[0].onExit(0,true);
 await vi.waitFor(()=>expect(f.sessions.status(f.account.id,"attempt-one")).toMatchObject({status:"complete",authorizationUrl:null,userCode:null,canSubmitCode:false}));
 expect(f.fake.calls[0].env.BROWSER).toBe("/usr/bin/true");
 expect(f.fake.calls[0].env.CLAUDE_CODE_FULL_SIGN_IN_LINK).toBe("1");
 expect(f.fake.calls[0].args).toEqual(["auth","login","--claudeai"]);
});

it("uses the official Codex handshake and matches completion IDs, including a notification before the start response",async()=>{
 const f=await fixture();
 expect(JSON.parse(f.fake.write.mock.calls[0][0])).toMatchObject({method:"initialize",params:{capabilities:null}});
 f.fake.data(initialize);
 expect(f.fake.write).toHaveBeenCalledWith(JSON.stringify({id:2,method:"account/login/start",params:{type:"chatgptDeviceCode"}})+"\n");
 f.fake.data({method:"account/login/completed",params:{loginId:"another-native",success:true}});
 f.fake.data(done);expect(f.finish).not.toHaveBeenCalled();
 f.fake.data(device);
 await vi.waitFor(()=>expect(f.sessions.status(f.account.id,"attempt-one").status).toBe("complete"));
 expect(f.fake.stop).toHaveBeenCalledWith(0);expect(f.finish).toHaveBeenCalledWith(f.account.id,"attempt-one",true);
 expect(f.sessions.status(f.account.id,"attempt-one")).toMatchObject({authorizationUrl:null,userCode:null});
});

it("shows the device code only while waiting and requires a fresh native account probe after success",async()=>{
 const f=await fixture();f.finish.mockResolvedValue(false);f.fake.data(initialize);f.fake.data(device);
 expect(f.sessions.status(f.account.id,"attempt-one")).toMatchObject({status:"waiting",userCode:"ABCD-1234",canSubmitCode:false});
 expect(()=>f.sessions.submit(f.account.id,"attempt-one","anything")).toThrow(/not waiting for a code/);
 f.fake.data(done);await vi.waitFor(()=>expect(f.sessions.status(f.account.id,"attempt-one")).toMatchObject({status:"error",authorizationUrl:null,userCode:null}));
});

it.each(["https://auth.openai.com.evil.test/device","https://auth.openai.com/unrelated","https://user@auth.openai.com/codex/device","https://auth.openai.com:9443/codex/device","https://auth.openai.com/codex/device\n"])("rejects unsafe device authorization URL %s",async url=>{
 const f=await fixture();f.fake.data(initialize);
 f.fake.data({...device,result:{...device.result,verificationUrl:url}});
 await vi.waitFor(()=>expect(f.sessions.status(f.account.id,"attempt-one").status).toBe("error"));
 expect(f.sessions.status(f.account.id,"attempt-one").authorizationUrl).toBeNull();
 expect(f.fake.stop).toHaveBeenCalled();
});

it("returns the official Codex browser URL without starting a terminal or accepting manual codes",async()=>{
 const f=await fixture();await f.sessions.cancel(f.account.id,"attempt-one");
 await f.sessions.start(f.account,await f.store.read(),f.root,"browser-attempt","browser");f.fake.data(initialize);
 expect(f.fake.write).toHaveBeenCalledWith(JSON.stringify({id:2,method:"account/login/start",params:{type:"chatgpt"}})+"\n");
 const authorizationUrl="https://auth.openai.com/oauth/authorize?state=fixture&code_challenge=fixture";
 f.fake.data({id:2,result:{type:"chatgpt",loginId:"browser-native",authUrl:authorizationUrl}});
 expect(f.sessions.status(f.account.id,"browser-attempt")).toMatchObject({mode:"browser",status:"waiting",authorizationUrl,userCode:null,canSubmitCode:false});
});

it("extracts a complete Claude URL from the official terminal hyperlink format",async()=>{
 const f=await fixture("claude");
 f.fake.data("Visit: \x1b]8;;"+claudeUrl+"\x1b\\"+claudeUrl+"\x1b]8;;\x1b\\\n");
 expect(f.sessions.status(f.account.id,"attempt-one")).toMatchObject({authorizationUrl:claudeUrl,status:"waiting"});
});

it("caps login time and stops the process before calling completion",async()=>{
 const f=await fixture("claude",20);f.fake.data(claudeUrl+"\n");
 await vi.waitFor(()=>expect(f.fake.stop).toHaveBeenCalled());
 expect(f.sessions.status(f.account.id,"attempt-one")).toMatchObject({status:"error",error:"Sign-in expired. Start sign-in again.",authorizationUrl:null});
 expect(f.finish).toHaveBeenCalledWith(f.account.id,"attempt-one",false);
});

async function controllerFixture(provider:"claude"|"codex"="codex"){
 const root=await mkdtemp(join(tmpdir(),"account-login-controller-"));roots.push(root);
 const fake=transport(),controller=new AccountController(root,{createProcess:fake.createProcess});closers.push(()=>controller.close());await controller.ready;
 await controller.store.change(state=>{state.sourceHomes={cursor:join(root,"source-cursor"),claude:join(root,"source-claude"),codex:join(root,"source-codex")};state.commands={cursor:null,claude:[process.execPath],codex:[process.execPath]};});
 const account=await controller.add(provider,"Fixture account");
 const paseo={} as PaseoApi;
 return{root,fake,controller,account,paseo};
}

it("reserves before native launch, keeps URLs out of registry, and clears state only after native exit and identity verification",async()=>{
 const f=await controllerFixture();
 f.fake.start.mockImplementation(()=>{expect(f.fake.calls).toHaveLength(1);});
 const session=await f.controller.startLogin(f.paseo,f.account.id);
 expect((await f.controller.store.read()).accounts.find(a=>a.id===f.account.id)).toMatchObject({loginToken:session.id,login:{sessionId:session.id,mode:"device"}});
 f.fake.data(initialize);f.fake.data(device);
 expect(await f.controller.getLoginStatus(f.account.id,session.id)).toMatchObject({authorizationUrl:device.result.verificationUrl,userCode:device.result.userCode});
 const bytes=await readFile(join(f.root,"registry.json"),"utf8");expect(bytes).not.toContain("ABCD-1234");expect(bytes).not.toContain("auth.openai.com");
 f.fake.data(done);
 await vi.waitFor(async()=>expect(await f.controller.getLoginStatus(f.account.id,session.id)).toMatchObject({status:"complete",authorizationUrl:null,userCode:null}));
 expect((await f.controller.store.read()).accounts.find(a=>a.id===f.account.id)).toMatchObject({loginToken:null,login:null,authStatus:"ready"});
 expect(boundaries.probe).toHaveBeenCalled();
});

it("says why a sign-in is refused while agents use the account, instead of blaming the CLI (#55)",async()=>{
 const f=await controllerFixture();
 // An agent that runs on the account.
 await f.controller.store.prepare("agent-on-it","codex",f.account.id);
 await f.controller.store.change(state=>{const binding=state.bindings.find(b=>b.agentId==="agent-on-it")!;binding.currentAccountId=f.account.id;binding.launchAccountId=f.account.id;binding.pendingAccountId=null;});
 await expect(f.controller.startLogin(f.paseo,f.account.id)).rejects.toThrow(/^Switch agents away from this account before signing in again\.$/);
 expect(f.fake.start).not.toHaveBeenCalled();
 // Nothing was reserved, so nothing waits to be cleared.
 const account=(await f.controller.store.read()).accounts.find(a=>a.id===f.account.id)!;
 expect(account.loginToken).toBeNull();expect(account.login??null).toBeNull();
});

it("preserves the login reservation if shutdown cannot be confirmed during startup",async()=>{
 const f=await controllerFixture();f.fake.write.mockImplementation(()=>{throw new Error("fixture startup failure");});f.fake.stop.mockRejectedValue(new Error("fixture shutdown unconfirmed"));
 await expect(f.controller.startLogin(f.paseo,f.account.id)).rejects.toThrow();
 const pending=(await f.controller.store.read()).accounts.find(a=>a.id===f.account.id)!;
 expect(pending.loginToken).toBeTruthy();expect(pending.login).toHaveProperty("sessionId",pending.loginToken);
 await expect(f.controller.startLogin(f.paseo,f.account.id)).rejects.toThrow(/already open/);
 await expect(f.controller.cancelLogin(f.paseo,f.account.id,pending.loginToken!)).rejects.toThrow();
 expect((await f.controller.store.read()).accounts.find(a=>a.id===f.account.id)?.loginToken).toBe(pending.loginToken);
});

it("rejects stale cancel and submit requests after a new attempt replaces the old one",async()=>{
 const f=await controllerFixture();const first=await f.controller.startLogin(f.paseo,f.account.id);
 await f.controller.cancelLogin(f.paseo,f.account.id,first.id);
 const second=await f.controller.startLogin(f.paseo,f.account.id);
 await expect(f.controller.cancelLogin(f.paseo,f.account.id,first.id)).rejects.toThrow(/no longer active/);
 await expect(f.controller.submitLoginCode(f.account.id,first.id,"fixture#fixture")).rejects.toThrow(/no longer active/);
 f.fake.calls[0].onExit(0,true);
 await vi.waitFor(async()=>expect((await f.controller.store.read()).accounts.find(a=>a.id===f.account.id)?.loginToken).toBe(second.id));
});

it("waits for an older identity probe after reserving the account and before launching native login",async()=>{
 const f=await controllerFixture();
 let release!:()=>void,entered!:()=>void;
 const gate=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
 boundaries.probe.mockImplementationOnce(async()=>{entered();await gate;return{identityKey:"old-identity",email:"old@example.test",plan:"plus",authStatus:"ready"};});
 const check=f.controller.checkAccount(f.account.id);await started;
 const login=f.controller.startLogin(f.paseo,f.account.id);
 try{
  await vi.waitFor(async()=>expect((await f.controller.store.read()).accounts.find(a=>a.id===f.account.id)?.loginToken).toBeTruthy());
  expect(f.fake.start).not.toHaveBeenCalled();
 }finally{release();await check;await login;}
 expect(f.fake.start).toHaveBeenCalledTimes(1);
 expect((await f.controller.store.read()).accounts.find(a=>a.id===f.account.id)?.identityKey).not.toBe("old-identity");
});

it("recovers an interrupted background reservation only after its matching watchdog receipt",async()=>{
 const f=await controllerFixture();
 await f.controller.store.change(state=>{const account=state.accounts.find(a=>a.id===f.account.id)!;account.loginToken="interrupted-session";account.login={sessionId:"interrupted-session",mode:"device"};});
 expect(await f.controller.getLoginStatus(f.account.id,"interrupted-session")).toMatchObject({status:"error",authorizationUrl:null,userCode:null});
 await expect(f.controller.cancelLogin(f.paseo,f.account.id,"interrupted-session")).rejects.toThrow(/still stopping/);
 expect((await f.controller.store.read()).accounts.find(a=>a.id===f.account.id)?.loginToken).toBe("interrupted-session");
 await mkdir(join(f.root,"logins"),{recursive:true});
 await writeFile(join(f.root,"logins",f.account.id+".json"),JSON.stringify({loginToken:"interrupted-session",exitCode:1,finishedAt:new Date().toISOString()}));
 await f.controller.cancelLogin(f.paseo,f.account.id,"interrupted-session");
 expect((await f.controller.store.read()).accounts.find(a=>a.id===f.account.id)).toMatchObject({loginToken:null,login:null});
});

const known={identityKey:"workspace",recoveryPrincipal:"known-member",email:"user@example.test",plan:"plus",authStatus:"ready" as const};
async function boundFixture(provider:"claude"|"codex"="claude"){
 const f=await controllerFixture(provider),store=f.controller.store,id=f.account.id;
 const original=await store.updateIdentity(id,known);
 await store.prepare("using",provider,id);
 await store.change(r=>{
  Object.assign(r.bindings[0],{currentAccountId:id,launchAccountId:id,pendingAccountId:null});
  r.accounts.find(a=>a.id===id)!.login=null;
  r.defaults[provider]=id;
 });
 await store.prepare("waiting",provider,id);
 await store.updateIdentity(id,{identityKey:null,email:null,plan:null,authStatus:"needs_auth"});
 const before=await store.read();
 boundaries.probe.mockResolvedValue(known);
 return {...f,store,id,original,before};
}
it.each(["claude","codex"] as const)("isolates %s reauthentication and atomically adopts only a verified profile",async provider=>{
 const {controller,paseo,store,id,fake,before,original}=await boundFixture(provider);
 const publicAccount=(await store.snapshot()).accounts.find(a=>a.id===id)!;
 expect(publicAccount.boundSignIn).toBe("verify");
 expect(publicAccount).not.toHaveProperty("recoveryPrincipal");
 const session=await controller.startLogin(paseo,id);
 const home=fake.calls[0].env[provider==="claude"?"CLAUDE_CONFIG_DIR":"CODEX_HOME"]!;
 expect(home).not.toBe(original.home);
 expect((await store.read()).accounts.find(a=>a.id===id)).toMatchObject({home:original.home,loginToken:session.id});
 await expect(controller.startLogin(paseo,id)).rejects.toThrow(/already open/);
 if(provider==="claude")fake.calls[0].onExit(0,true);
 else{fake.data(initialize);fake.data(device);fake.data(done);}
 await vi.waitFor(async()=>expect((await controller.getLoginStatus(id,session.id)).status).toBe("complete"));
 expect(boundaries.probe.mock.calls[0][0].home).toBe(home);
 const after=await store.read();
 expect(after.bindings).toEqual(before.bindings);
 expect(after.defaults).toEqual(before.defaults);
 expect(after.accounts.find(a=>a.id===id)).toMatchObject({...known,home,login:null,loginToken:null,retiredRevisions:[null]});
 expect((await store.snapshot()).accounts.find(a=>a.id===id)).not.toHaveProperty("profileRevision");
 await store.change(r=>{r.bindings=[];r.defaults[provider]=null;});
 boundaries.remove.mockClear();
 await controller.remove(id);
 expect(boundaries.remove.mock.calls.map(([a])=>a.home)).toEqual([original.home,home]);
});
it.each(["other-member",null])("discards another or unknown member of the same Codex workspace (%s)",async recoveryPrincipal=>{
 const {controller,paseo,store,id,fake,before}=await boundFixture("codex");
 boundaries.probe.mockResolvedValue({...known,recoveryPrincipal});
 const session=await controller.startLogin(paseo,id);
 const home=fake.calls[0].env.CODEX_HOME!;
 await writeFile(join(home,"auth.json"),"fixture");
 fake.data(initialize);fake.data(device);fake.data(done);
 await vi.waitFor(async()=>expect(await controller.getLoginStatus(id,session.id)).toMatchObject({status:"error",error:expect.stringContaining("original account")}));
 expect(await store.read()).toEqual(before);
 await expect(readFile(join(home,"auth.json"))).rejects.toMatchObject({code:"ENOENT"});
});
it("does not publish an isolated sign-in canceled during verification",async()=>{
 const {controller,paseo,store,id,fake,original}=await boundFixture();
 let resume!:()=>void;
 const gate=new Promise<void>(done=>{resume=done;});
 boundaries.probe.mockImplementationOnce(async()=>{await gate;return known;});
 const session=await controller.startLogin(paseo,id);
 fake.calls[0].onExit(0,true);
 await vi.waitFor(()=>expect(boundaries.probe).toHaveBeenCalled());
 const cancel=controller.cancelLogin(paseo,id,session.id);
 await vi.waitFor(()=>expect(fake.stop).toHaveBeenCalled());
 resume();await cancel;
 expect((await store.read()).accounts.find(a=>a.id===id)).toMatchObject({home:original.home,loginToken:null});
 expect((await controller.getLoginStatus(id,session.id)).status).toBe("error");
});
it("requires cleanup before releasing a failed recovery and retries it on cancel",async()=>{
 const {controller,paseo,store,id,fake,original}=await boundFixture();
 boundaries.remove.mockRejectedValueOnce(new Error("fixture cleanup failure"));
 const session=await controller.startLogin(paseo,id);
 fake.calls[0].onExit(1,true);
 await vi.waitFor(async()=>expect((await controller.getLoginStatus(id,session.id)).status).toBe("error"));
 expect((await store.read()).accounts.find(a=>a.id===id)?.loginToken).toBe(session.id);
 await controller.cancelLogin(paseo,id,session.id);
 expect((await store.read()).accounts.find(a=>a.id===id)).toMatchObject({loginToken:null,home:original.home});
});

it("discards an interrupted recovery after restart even with a zero exit receipt",async()=>{
 const {controller,paseo,store,id,root,original}=await boundFixture();
 const session=await controller.startLogin(paseo,id);
 await mkdir(join(root,"logins"),{recursive:true});
 await writeFile(join(root,"logins",id+".json"),JSON.stringify({loginToken:session.id,exitCode:0}));
 const restarted=new AccountController(root);
 closers.push(()=>restarted.close());
 expect(await restarted.getLoginStatus(id,session.id)).toMatchObject({status:"error"});
 expect((await store.read()).accounts.find(a=>a.id===id)).toMatchObject({home:original.home,loginToken:null});
 expect(boundaries.probe.mock.calls.every(([profile])=>profile.home===original.home)).toBe(true);
});

async function legacyAttempt(){
 const f=await boundFixture();
 await f.store.change(r=>{delete r.accounts.find(a=>a.id===f.id)!.recoveryPrincipal;});
 boundaries.probe.mockResolvedValue({...known,organization:"org"});
 const session=await f.controller.startLogin(f.paseo,f.id);
 f.fake.calls[0].onExit(0,true);
 const status=()=>f.controller.getLoginStatus(f.id,session.id);
 await vi.waitFor(async()=>expect((await status()).status).toBe("confirm"));
 const confirmation=(await status()).confirmation!;
 return {...f,session,status,confirmation,confirm:()=>f.controller.confirmLogin(f.id,session.id,confirmation.id)};
}

it("requires a one-use decision for a legacy Claude profile and remembers the verified user",async()=>{
 const {controller,store,id,session,status,confirmation,confirm,original,before}=await legacyAttempt();
 expect(confirmation).toMatchObject({email:known.email,organization:"org",chats:2});
 expect((await store.read()).accounts.find(a=>a.id===id)).toMatchObject({home:original.home,loginToken:session.id});
 expect(JSON.stringify(await store.read())).not.toContain(confirmation.id);
 await expect(controller.confirmLogin(id,session.id,"stale")).rejects.toThrow();
 expect((await status()).status).toBe("confirm");
 expect(await confirm()).toMatchObject({status:"verifying"});
 await expect(confirm()).rejects.toThrow();
 await vi.waitFor(async()=>expect((await status()).status).toBe("complete"));
 const after=await store.read();
 expect(after.accounts.find(a=>a.id===id)).toMatchObject({...known,loginToken:null});
 expect(after.bindings).toEqual(before.bindings);
 expect(after.defaults).toEqual(before.defaults);
 expect((await store.snapshot()).accounts.find(a=>a.id===id)?.boundSignIn).toBe("verify");
});

it.each(["changed user","changed chats","cancel","shutdown"] as const)("keeps the old profile on legacy confirmation failure: %s",async reason=>{
 const {controller,paseo,store,id,session,status,confirm,original}=await legacyAttempt();
 if(reason==="cancel")await controller.cancelLogin(paseo,id,session.id);
 else if(reason==="shutdown")await controller.close();
 else{
  if(reason==="changed user")boundaries.probe.mockResolvedValue({...known,recoveryPrincipal:"different",organization:"other"});
  else await store.prepare("new-agent","claude",id);
  await confirm();
 }
 await vi.waitFor(async()=>expect((await status()).status).toBe("error"));
 expect((await store.read()).accounts.find(a=>a.id===id)).toMatchObject({home:original.home,loginToken:null});
 await expect(confirm()).rejects.toThrow();
});

it("never falls back to manual linking after conflicting identity evidence",async()=>{
 const {controller,paseo,store,id}=await boundFixture();
 await store.change(r=>{r.accounts.find(a=>a.id===id)!.recoveryPrincipal=null;});
 await expect(controller.startLogin(paseo,id)).rejects.toThrow(/Switch agents/);
});
