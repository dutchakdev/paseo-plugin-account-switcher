import { execFile } from "node:child_process";
import { promisify, stripVTControlCharacters } from "node:util";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { lstat, readFile, realpath, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { PaseoApi } from "./paseo-api";
import { AccountSchema, missingCli, type Account, type LoginSession, type Provider, type UsageSnapshot } from "../shared/contracts";
import { AccountStore, accountFrom, boundAccount, type Registry, type StoredAccount, type StoredBinding } from "./store";
import { buildAccountEnv, prepareProfile } from "./profiles";
import { checkApiKey, keyFile, keyHint, keyIdentity, readCodexKey, readKeyFile, removeKeyFile, writeCodexKey, writeKeyFile } from "./api-keys";
import { atomicWrite, isMissing } from "./files";
import { accountCommand, accountEnvironment, launchLogin, probeAccount, removeAccountCredentials } from "./auth";
import { installIntegration, restoreIntegration, writeLaunchers, prepareRuntime, reconcileIntegration } from "./integration";
import { SwitchRefusal, SwitchService } from "./switching";
import { createUsageService, readCredentialVersion, usageChecksEnabled, type AccountReadOptions, type QuotaAccount } from "./usage";
import { renewExpiredClaudeToken } from "./usage/claude";
import { LoginRefusal, LoginSessions, type LoginDependencies } from "./login";
import { receiptProcessRuns } from "./process-identity";
import { ROTATE_THRESHOLD_BYTES, claudeTranscriptPath, needsRotation, readRedirect, recordRotation, rotateTranscript, type RotationRecord } from "./rotation";

const execFileAsync=promisify(execFile);
// Paseo sets these for its own Node processes, this plugin's included, and removes them before it starts an outside
// command. Inherited, ELECTRON_RUN_AS_NODE makes an Electron executable, such as a `paseo` link to the desktop app's
// executable left by an older install, run as plain Node, which then fails to load "agent" as a script.
const RUNTIME_ENV=["PASEO_NODE_ENV","PASEO_DESKTOP_MANAGED","PASEO_SUPERVISED","ELECTRON_RUN_AS_NODE","ELECTRON_NO_ATTACH_CONSOLE","ESBUILD_BINARY_PATH"];
// PASEO_CLI names the desktop app's bundled CLI, for the daemon the app starts and for one started from the app's terminal,
// which inherits it and can outlive the app. A standalone daemon finds `paseo` on PATH.
function paseoCli(){const env={...process.env};for(const key of RUNTIME_ENV)delete env[key];return{command:process.env.PASEO_CLI?.trim()||"paseo",env};}
// A revoked sign-in fails every renewal; this bounds how often it starts the CLI.
const RENEWAL_INTERVAL=600000;
// A new agent's binding is written before its CLI starts, and Paseo reports no failed creation. This covers the time until the
// CLI reads the binding, where each plugin hook gets 30 seconds; from then on the launcher's receipt says whether that CLI still runs.
const CREATION_WAIT=600000;
// Agent statuses that show a launch got under way, for the receipt check: the Accounts list waits for a session that is
// up. Failover also takes "error", which Paseo sets when a turn fails, before the plugin's turn_ended hook runs: the
// launcher wrote the receipt when it started the CLI, so the receipt still names the account the agent started on.
const STARTED=["idle","running"],STARTED_FOR_FAILOVER=[...STARTED,"error"];
type ParkedLaunch={live:boolean;accountId:string;token:string|null};
const INTEGRATION_DISABLED="Integration is disabled. The next reload will use the system CLI.";
/** A binding disabling integration parked: unconfirmed, with the disabled message, its old account kept as pending. */
function parked(binding:StoredBinding):boolean{return binding.status==="error"&&binding.error===INTEGRATION_DISABLED&&binding.currentAccountId===null;}
export class AccountController {
 readonly store:AccountStore;
 readonly ready:Promise<void>;
 readonly usage:ReturnType<typeof createUsageService>;
 private readonly checks=new Map<string,Promise<StoredAccount>>();
 private readonly credentialVersions=new Map<string,string>();
 private readonly credentialProofs=new Map<string,{version:string;identityKey:string;generation:number}>();
 private readonly renewals=new Map<string,number>();
 private readonly switches=new Map<PaseoApi,SwitchService>();
 private readonly applying=new Set<string>();
 private runtimeReady:Promise<void>|undefined;
 private readonly quotaFlights=new Map<string,Promise<QuotaAccount[]>>();
 private integrationChanging=false;
 private readonly startingLogins=new Set<string>();
 private disposed=false;
 private readonly logins:LoginSessions;
 private readonly keyDependencies:{check:typeof checkApiKey;writeCodexKey:typeof writeCodexKey};
 private readonly readingListeners=new Set<(snapshot:UsageSnapshot)=>void>();
 private keyOps:Promise<unknown>=Promise.resolve();
 private serializeKeyOp<T>(operation:()=>Promise<T>):Promise<T>{
  const task=this.keyOps.catch(()=>{}).then(operation);
  this.keyOps=task;
  return task;
 }
 constructor(root=join(process.env.PASEO_HOME||join(homedir(),".paseo"),"account-switcher"),loginDependencies:Omit<LoginDependencies,"finish">={},keyDependencies:Partial<{check:typeof checkApiKey;writeCodexKey:typeof writeCodexKey}>={}) {
  this.store=new AccountStore(root);
  this.keyDependencies={check:keyDependencies.check??checkApiKey,writeCodexKey:keyDependencies.writeCodexKey??writeCodexKey};
  this.logins=new LoginSessions({...loginDependencies,finish:(id,token,successful)=>this.completeBackgroundLogin(id,token,successful)});
  this.ready=this.store.initialize({claude:resolve(process.env.CLAUDE_CONFIG_DIR||join(homedir(),".claude")),codex:resolve(process.env.CODEX_HOME||join(homedir(),".codex"))}).then(async()=>{
   await writeLaunchers(this.store);
   // A crash during reload must not leave an unconfirmed account marked applied.
   await this.store.change(state=>{for(const b of state.bindings){if(b.status==="switching"){b.currentAccountId=null;b.launchToken=null;b.status="error";b.error="The account switch was interrupted. Account not confirmed; apply the account again.";}}});
  });
  this.usage=createUsageService({getAccounts:input=>this.quotaAccounts(input),cachePath:join(root,"usage-cache.json"),checksEnabled:()=>usageChecksEnabled(join(dirname(root),"config.json")),onReading:snapshot=>this.notifyReading(snapshot)});
  void this.ready.then(()=>{if(!this.disposed)this.usage.start();}).catch(()=>{});
 }
 async ensureRuntime(paseo:PaseoApi){
  await this.ready;
  if(!this.runtimeReady){this.runtimeReady=prepareRuntime(paseo,this.store).catch(error=>{this.runtimeReady=undefined;throw error;});}
  await this.runtimeReady;
  await reconcileIntegration(paseo,this.store);
 }
 async snapshot(paseo:PaseoApi){
  await this.ready;
  if(this.integrationChanging)return this.store.snapshot();
  await this.ensureRuntime(paseo);
  await this.reconcileDeletedAgents(paseo);
  await this.reconcileLogins();
  const state=await this.store.read();
  for(const binding of state.bindings)await this.confirmLaunch(paseo,state,binding,STARTED);
  return this.store.snapshot();
 }
 /** Confirms that an agent runs on the account it was launched on: the launcher's receipt names that account and launch,
  * and the agent's status is one of `started`. True once the binding records it as the agent's account. */
 private async confirmLaunch(paseo:PaseoApi,state:Registry,binding:StoredBinding,started:readonly string[]):Promise<boolean>{
  if(!state.integration.enabled||this.integrationChanging||binding.currentAccountId!==null||binding.status!=="ready"||!binding.launchAccountId||!binding.launchToken)return false;
  try{
   const receipt=JSON.parse(await readFile(join(this.store.root,"receipts",encodeURIComponent(binding.agentId)+".json"),"utf8"));
   if(receipt.accountId!==binding.launchAccountId||receipt.launchToken!==binding.launchToken)return false;
   const live=await paseo.agents.ref(binding.agentId).refresh();
   if(!live||!started.includes(live.agent.status))return false;
   return await this.store.change(r=>{const b=r.bindings.find(b=>b.agentId===binding.agentId);if(r.integration.enabled&&!this.integrationChanging&&b&&b.launchToken===binding.launchToken&&b.launchAccountId===binding.launchAccountId&&b.currentAccountId===null&&b.status==="ready"){b.currentAccountId=binding.launchAccountId;b.launchToken=null;b.registrationObserved=true;return true;}return false;});
  }catch{/* The UI keeps the account unconfirmed until native startup succeeds. */return false;}
 }
 /** The account an agent runs on, for failover. A launch not confirmed yet is confirmed now by its receipt, the check
  * `snapshot` makes while the app polls: an agent started with no app open (a schedule, a heartbeat, `paseo run`) would
  * otherwise wait for that. Unlike `snapshot` it also accepts an agent a failed turn left in "error". Null when nothing
  * confirms one. `state` is the registry to take the binding from, the latest by default. */
 async accountOf(paseo:PaseoApi,agentId:string,provider:Provider,state?:Registry):Promise<string|null>{
  await this.ready;
  const registry=state??await this.store.read(),known=boundAccount(registry,agentId,provider);
  if(known)return known;
  const binding=registry.bindings.find(b=>b.agentId===agentId&&b.provider===provider);
  return binding&&await this.confirmLaunch(paseo,registry,binding,STARTED_FOR_FAILOVER)?binding.launchAccountId:null;
 }
 async observeAgentRegistration(agentId:string){
  await this.ready;
  await this.store.change(r=>{const binding=r.bindings.find(b=>b.agentId===agentId);if(binding)binding.registrationObserved=true;});
 }
 private async reconcileDeletedAgents(paseo:PaseoApi){
  const before=await this.store.read();
  if(!before.bindings.length)return;
  const captured=new Map(before.bindings.map(binding=>[binding.agentId,JSON.stringify(binding)]));
  const existing=new Set<string>(),cursors=new Set<string>();
  let cursor:string|undefined,complete=false;
  try{
   for(let page=0;page<1000;page++){
    const result=await paseo.agents.list({filter:{includeArchived:true},page:{limit:200,...(cursor?{cursor}:{})}});
    if(!Array.isArray(result.entries)||typeof result.pageInfo?.hasMore!=="boolean")return;
    for(const entry of result.entries){const id=entry.agent?.id;if(typeof id!=="string"||!id||existing.has(id))return;existing.add(id);}
    if(!result.pageInfo.hasMore){if(result.pageInfo.nextCursor!==null)return;complete=true;break;}
    const next=result.pageInfo.nextCursor;if(typeof next!=="string"||!next||cursors.has(next))return;cursors.add(next);cursor=next;
   }
  }catch{return;}
  if(!complete)return;
  // The list leaves agents out, those in background workspaces among them, so only Paseo's answer for the agent itself proves it is gone.
  const now=Date.now(),gone=new Set<string>();
  for(const binding of before.bindings){
   if(existing.has(binding.agentId)||this.applying.has(binding.agentId)||binding.status==="switching")continue;
   if(!binding.registrationObserved&&binding.currentAccountId===null&&!await this.creationOver(binding,now))continue;
   const known=await paseo.agents.ref(binding.agentId).refresh().then(found=>!!found,()=>undefined);
   if(known)existing.add(binding.agentId);else if(known===false)gone.add(binding.agentId);
  }
  await this.store.change(r=>{
   r.bindings=r.bindings.filter(binding=>{
    if(existing.has(binding.agentId)){binding.registrationObserved=true;return true;}
    if(captured.get(binding.agentId)!==JSON.stringify(binding)||this.applying.has(binding.agentId)||binding.status==="switching")return true;
    if(gone.has(binding.agentId))return false;
    // session_open runs before native creation/registration, so a new agent's binding that has never appeared in Paseo
    // may belong to a creation still under way. A binding from before 0.9 starts its wait here.
    if(!binding.registrationObserved&&binding.currentAccountId===null)binding.boundAt??=new Date(now).toISOString();
    return true;
   });
  });
 }
 /** Whether a new agent's creation can no longer use its profile: the wait is over and no CLI of its launch still runs.
  * A profile that may be in use is not released, so anything unclear about the receipt keeps the binding. */
 private async creationOver(binding:StoredBinding,now:number):Promise<boolean>{
  if(!binding.boundAt||now-Date.parse(binding.boundAt)<CREATION_WAIT)return false;
  let pid:unknown,at:unknown;
  try{({pid,at}=JSON.parse(await readFile(join(this.store.root,"receipts",encodeURIComponent(binding.agentId)+".json"),"utf8")));}
  catch(error){return (error as NodeJS.ErrnoException).code==="ENOENT";}
  if(typeof pid!=="number"||!Number.isInteger(pid)||pid<=0)return false;
  return !await receiptProcessRuns(pid,at);
 }
 async setDefault(provider:Provider,id:string|null){
  await this.ready;
  if(id===null){await this.store.change(r=>{r.defaults[provider]=null;r.keyFallback[provider]=false;});return;}
  const before=await this.store.read(),account=accountFrom(before,id);
  if(account.kind==="apiKey")throw new Error("An API key cannot be the default.");
  if(account.provider!==provider)throw new Error("The account belongs to another provider.");
  if(account.loginToken)throw new Error("Account sign-in is still in progress.");
  const checked=await this.checkAccount(id);
  if(checked.authStatus!=="ready")throw new Error("Sign in and verify authentication before making this the default account.");
  await this.store.change(r=>{const current=accountFrom(r,id);if(r.defaults[provider]!==before.defaults[provider])throw new Error("The default account changed; select it again.");if(current.loginToken||current.generation!==checked.generation||current.authStatus!=="ready")throw new Error("Account authentication changed; check sign-in again.");r.defaults[provider]=id;});
 }
 async checkAccount(id:string,verifyCredentials=false):Promise<StoredAccount> {
  await this.ready;
  const existing=this.checks.get(id);
  if(existing){if(!verifyCredentials)return existing;await existing.catch(()=>{});return this.checkAccount(id,true);}
  const task=(async()=>{
   const state=await this.store.read(), account=accountFrom(state,id);
   if(!state.available[account.provider])throw new Error(missingCli(account.provider));
   if(account.kind==="apiKey"){
    return this.serializeKeyOp(async()=>{
     const currentState=await this.store.read(),latest=accountFrom(currentState,id);
     if(latest.kind!=="apiKey")return latest;
     if(!currentState.available[latest.provider])throw new Error(missingCli(latest.provider));
     const raw=latest.provider==="claude"?await readKeyFile(this.store.root,latest.id):await readCodexKey(latest.home);
     const key=raw?.trim()||null;
     if(!key){
      return this.store.change(r=>{
       const current=accountFrom(r,id);
       if(current.generation!==latest.generation)return current;
       current.authStatus="needs_auth";
       return current;
      });
     }
     const result=await this.keyDependencies.check(latest.provider,key);
     return this.store.change(r=>{
      const current=accountFrom(r,id);
      if(current.generation!==latest.generation)return current;
      if(result.status==="ready"){
       current.authStatus="ready";
       current.models=result.models;
       const identity=keyIdentity(key);
       if(current.identityKey!==identity){current.identityKey=identity;current.keyHint=keyHint(key);current.generation++;}
      }else if(result.status==="rejected"){
       current.authStatus="needs_auth";
      }else{
       current.authStatus="error";
      }
      return current;
     });
    });
   }
   if(account.loginToken)throw new Error("Finish signing in, then click “Check sign-in”.");
   let identity:Awaited<ReturnType<typeof probeAccount>>;
   let stableVersion:string|undefined;
   if(verifyCredentials){
    this.credentialProofs.delete(id);
    const quota=this.toQuotaAccount(account,state);
    // An idle account's token expires with no CLI running to renew it. Renew before the proof, so it covers the new token.
    if(account.provider==="claude"&&Date.now()-(this.renewals.get(id)??-Infinity)>=RENEWAL_INTERVAL&&await renewExpiredClaudeToken(quota)){this.renewals.set(id,Date.now());console.log(`Asked the Claude CLI to renew the expired access token of account ${id}.`);}
    for(let attempt=0;;attempt++){
     const before=await readCredentialVersion(quota);
     identity=await probeAccount(account,state);
     const after=await readCredentialVersion(quota);
     if(after!=="unavailable")this.credentialVersions.set(id,after);
     if(before===after&&after.startsWith("present:")){stableVersion=after;break;}
     if(attempt===1||before==="unavailable"||after==="unavailable")break;
    }
   }else identity=await probeAccount(account,state);
   // A transient CLI failure cannot change identity or discard the last quota.
   const updated=await this.store.updateIdentity(id,identity.authStatus==="error"?{identityKey:account.identityKey,email:account.email,plan:account.plan,authStatus:"error"}:identity,account);
   if(stableVersion&&identity.authStatus==="ready"&&identity.identityKey&&updated.authStatus==="ready"&&updated.identityKey===identity.identityKey&&!updated.loginToken)this.credentialProofs.set(id,{version:stableVersion,identityKey:identity.identityKey,generation:updated.generation});
   if(updated.generation!==account.generation&&!verifyCredentials)await this.usage.invalidate(id);
   return updated;
  })();
  this.checks.set(id,task);
  try{return await task;}finally{if(this.checks.get(id)===task)this.checks.delete(id);}
 }
 async quotaAccounts(input:AccountReadOptions={}):Promise<QuotaAccount[]> {
  const key=input.verifyAccountId??"";
  const existing=this.quotaFlights.get(key);if(existing)return existing;
  const task=this.readQuotaAccounts(input);this.quotaFlights.set(key,task);
  try{return await task;}finally{if(this.quotaFlights.get(key)===task)this.quotaFlights.delete(key);}
 }
 private async readQuotaAccounts(input:AccountReadOptions):Promise<QuotaAccount[]> {
  await this.ready;
  await this.reconcileLogins();
  const initial=await this.store.read();
  const target=initial.accounts.find(account=>account.id===input.verifyAccountId);
  if(target&&target.kind!=="apiKey"&&initial.available[target.provider]&&initial.commands[target.provider]&&!target.loginToken)await this.checkAccount(target.id,true).catch(()=>{this.credentialProofs.delete(target.id);});
  const state=await this.store.read();
  return state.accounts.filter(a=>a.kind!=="apiKey"&&state.available[a.provider]&&state.commands[a.provider]&&!a.loginToken).map(account=>this.toQuotaAccount(account,state));
 }
 private toQuotaAccount(account:StoredAccount,state:Registry):QuotaAccount {
   const env=accountEnvironment(account,state);
   const credentialHome=account.provider==="claude"?(env.CLAUDE_SECURESTORAGE_CONFIG_DIR??env.CLAUDE_CONFIG_DIR)||join(env.HOME||homedir(),".claude"):account.home;
   const quota:QuotaAccount={id:account.id,provider:account.provider,home:credentialHome,identityKey:account.identityKey,generation:account.generation,command:accountCommand(state,account.provider),env,requireIdentityVerification:account.identityKey!==null};
   quota.credentialVersion=this.credentialVersions.get(account.id);
   const proof=this.credentialProofs.get(account.id);
   if(account.authStatus==="ready"&&proof?.identityKey===account.identityKey&&proof?.generation===account.generation)quota.identityCredentialVersion=proof.version;
   return quota;
 }
 async add(provider:Provider,label:string) {
  await this.ready;
  if(!(await this.store.read()).available[provider])throw new Error(missingCli(provider));
  const account=await this.store.add(provider,label);
  try{const state=await this.store.read();await prepareProfile({provider,home:account.home,sourceHome:state.sourceHomes[provider],sourceEnvironment:state.sourceEnvironment[provider]});return AccountSchema.parse(account);}
  catch(error){await this.store.remove(account.id,async()=>{await rm(dirname(account.home),{recursive:true,force:true});});throw error;}
 }
 private async verifyApiKey(provider:Provider,key:string):Promise<string[]>{
  const result=await this.keyDependencies.check(provider,key);
  if(result.status==="rejected")throw new Error("The key was rejected.");
  if(result.status==="unverified")throw new Error("Could not verify the key; try again.");
  return result.models;
 }
 private async storeApiKey(provider:Provider,account:StoredAccount,state:Registry,key:string):Promise<void>{
  if(provider==="claude")await writeKeyFile(this.store.root,account.id,key);
  else await this.keyDependencies.writeCodexKey(accountCommand(state,"codex"),buildAccountEnv("codex",account.home,process.env),key);
 }
 async addKey(provider:Provider,label:string,key:string):Promise<Account>{
  await this.ready;
  const trimmed=key.trim();
  if(!(await this.store.read()).available[provider])throw new Error(missingCli(provider));
  const models=await this.verifyApiKey(provider,trimmed);
  const identity=keyIdentity(trimmed);
  return this.serializeKeyOp(async()=>{
   const initial=await this.store.read();
   if(!initial.available[provider])throw new Error(missingCli(provider));
   const duplicate=initial.accounts.find(a=>a.provider===provider&&a.identityKey===identity);
   if(duplicate)throw new Error(`This key is already added as ${duplicate.label}.`);
   const account=await this.store.add(provider,label,"apiKey");
   try{
    const state=await this.store.read();
    await prepareProfile({provider,home:account.home,sourceHome:state.sourceHomes[provider],sourceEnvironment:state.sourceEnvironment[provider],kind:"apiKey"});
    await this.storeApiKey(provider,account,state,trimmed);
    return await this.store.change(r=>{
     const conflict=r.accounts.find(a=>a.id!==account.id&&a.provider===provider&&a.identityKey===identity);
     if(conflict)throw new Error(`This key is already added as ${conflict.label}.`);
     const current=accountFrom(r,account.id);
     current.identityKey=identity;
     current.keyHint=keyHint(trimmed);
     current.models=models;
     current.plan="API key";
     current.email=null;
     current.authStatus="ready";
     return AccountSchema.parse(current);
    });
   }catch(error){
    let rollbackFailed=false;
    for(const step of [
     ()=>removeKeyFile(this.store.root,account.id),
     ()=>rm(dirname(account.home),{recursive:true,force:true}),
     ()=>this.store.remove(account.id),
    ]){
     try{await step();}catch{rollbackFailed=true;}
    }
    if(rollbackFailed)console.error("Could not roll back failed API key addition.");
    throw error;
   }
  });
 }
 async replaceKey(id:string,key:string):Promise<Account>{
  await this.ready;
  const trimmed=key.trim();
  const initial=await this.store.read(),account=accountFrom(initial,id);
  if(account.kind!=="apiKey")throw new Error("Only an API key can be replaced.");
  if(!initial.available[account.provider])throw new Error(missingCli(account.provider));
  const models=await this.verifyApiKey(account.provider,trimmed);
  const identity=keyIdentity(trimmed);
  return this.serializeKeyOp(async()=>{
   const state=await this.store.read(),current=accountFrom(state,id);
   if(current.kind!=="apiKey")throw new Error("Only an API key can be replaced.");
   if(!state.available[current.provider])throw new Error(missingCli(current.provider));
   const duplicate=state.accounts.find(a=>a.id!==id&&a.provider===current.provider&&a.identityKey===identity);
   if(duplicate)throw new Error(`This key is already added as ${duplicate.label}.`);
   const secretPath=current.provider==="claude"?keyFile(this.store.root,current.id):join(current.home,"auth.json");
   let previousSecret:Buffer|"absent";
   try{
    previousSecret=await readFile(secretPath);
   }catch(error){
    if(isMissing(error))previousSecret="absent";
    else throw error;
   }
   try{
    await this.storeApiKey(current.provider,current,state,trimmed);
    return await this.store.change(r=>{
     const updated=accountFrom(r,id);
     if(updated.kind!=="apiKey")throw new Error("Only an API key can be replaced.");
     const conflict=r.accounts.find(a=>a.id!==id&&a.provider===updated.provider&&a.identityKey===identity);
     if(conflict)throw new Error(`This key is already added as ${conflict.label}.`);
     updated.identityKey=identity;
     updated.keyHint=keyHint(trimmed);
     updated.models=models;
     updated.authStatus="ready";
     updated.generation++;
     return AccountSchema.parse(updated);
    });
   }catch(error){
    try{
     if(previousSecret==="absent")await rm(secretPath,{force:true});
     else await atomicWrite(secretPath,previousSecret,0o600);
    }catch{
     console.error("Could not restore previous API key after failed replacement.");
    }
    throw error;
   }
  });
 }
 async setKeyFallback(provider:Provider,enabled:boolean):Promise<void>{
  await this.ready;
  await this.store.change(r=>{r.keyFallback[provider]=enabled;});
 }
 async login(paseo:PaseoApi,id:string,workspaceId?:string,mode?:"device"|"browser") {
  await this.ready;
  if(accountFrom(await this.store.read(),id).kind==="apiKey")throw new Error("An API key has no sign-in. Use Replace key instead.");
  await this.reconcileDeletedAgents(paseo);
  if(this.startingLogins.has(id))throw new Error("Sign-in is already being prepared.");
  const token=randomUUID();
  await this.store.change(state=>{const account=accountFrom(state,id);if(account.kind==="apiKey")throw new Error("An API key has no sign-in. Use Replace key instead.");if(account.source!=="managed")throw new Error("Add a separate account for isolated sign-in.");if(account.loginToken)throw new Error("Sign-in is already open. Continue in the Paseo terminal.");if(state.bindings.some(b=>b.currentAccountId===id||b.launchAccountId===id||b.currentAccountId===null&&b.pendingAccountId===id))throw new Error("Switch agents away from this account before signing in again.");account.loginToken=token;account.login=null;});
  this.usage.invalidate(id);
  this.startingLogins.add(id);
  try{
   // A status probe started before the reservation must finish before the CLI
   // can replace credentials. Completion then always probes the new identity.
   await this.checks.get(id)?.catch(()=>{});
   const session=await launchLogin(paseo,this.store,id,workspaceId,mode);
   await this.store.change(r=>{const a=accountFrom(r,id);if(a.loginToken===token)a.login=session;});
   return session;
  }catch(error){await this.store.change(r=>{const a=accountFrom(r,id);if(a.loginToken===token){a.loginToken=null;a.login=null;}});throw error;}
  finally{this.startingLogins.delete(id);}
 }
 async startLogin(paseo:PaseoApi,id:string,mode:"device"|"browser"="device"):Promise<LoginSession>{
  await this.ready;
  if(this.disposed)throw new Error("Account sign-in is shutting down. Try again shortly.");
  if(accountFrom(await this.store.read(),id).kind==="apiKey")throw new Error("An API key has no sign-in. Use Replace key instead.");
  await this.reconcileDeletedAgents(paseo);
  if(this.startingLogins.has(id))throw new Error("Sign-in is already being prepared.");
  this.startingLogins.add(id);
  const token=randomUUID();
  try{
   const registry=await this.store.read(),account=accountFrom(registry,id);
   if(account.loginToken)throw new Error("Sign-in is already open. Continue or cancel the current attempt.");
   if(account.source!=="managed")throw new Error("Add a separate account for isolated sign-in.");
   return await this.logins.start(account,registry,this.store.root,token,mode,async()=>{
    await this.store.change(state=>{const current=accountFrom(state,id);if(current.loginToken)throw new LoginRefusal("Sign-in is already open. Continue or cancel the current attempt.");if(state.bindings.some(b=>b.currentAccountId===id||b.launchAccountId===id||b.currentAccountId===null&&b.pendingAccountId===id))throw new LoginRefusal("Switch agents away from this account before signing in again.");current.loginToken=token;current.login={sessionId:token,mode:account.provider==="claude"?"browser":mode};});
    this.usage.invalidate(id);
    await this.checks.get(id)?.catch(()=>{});
   });
  }catch(error){
   // LoginSessions stops its already-established watchdog before rejecting.
   // Clear only our reservation, never a newer attempt.
   if(!this.logins.has(id,token))await this.store.change(r=>{const account=accountFrom(r,id);if(account.loginToken===token){account.loginToken=null;account.login=null;}});
   throw error;
  }finally{this.startingLogins.delete(id);}
 }
 private async completeBackgroundLogin(id:string,token:string,successful:boolean):Promise<boolean>{
  const cleared=await this.store.change(state=>{const account=accountFrom(state,id);if(account.loginToken!==token)return false;account.loginToken=null;account.login=null;return true;});
  if(!cleared)return false;
  const account=await this.checkAccount(id);
  void this.usage.refresh(id).catch(()=>{});
  return successful&&account.authStatus==="ready"&&!account.loginToken;
 }
 async getLoginStatus(id:string,sessionId:string):Promise<LoginSession>{
  await this.ready;
  if(this.logins.has(id,sessionId))return this.logins.status(id,sessionId);
  const account=accountFrom(await this.store.read(),id);
  if(!account.login||!("sessionId" in account.login)||account.login.sessionId!==sessionId)throw new Error("This sign-in attempt is no longer active. Start sign-in again.");
  let completed=false;
  try{const receipt=JSON.parse(await readFile(join(this.store.root,"logins",id+".json"),"utf8"));if(receipt.loginToken===sessionId){const checked=await this.finishLogin(id);completed=receipt.exitCode===0&&checked.authStatus==="ready";}}catch{/* The watchdog must confirm exit before releasing the reservation. */}
  return{id:sessionId,accountId:id,provider:account.provider,mode:account.login.mode,status:completed?"complete":"error",authorizationUrl:null,userCode:null,canSubmitCode:false,expiresAt:null,error:completed?null:"Sign-in was interrupted. Cancel this attempt, then start sign-in again."};
 }
 async submitLoginCode(id:string,sessionId:string,code:string):Promise<LoginSession>{
  await this.ready;
  if(accountFrom(await this.store.read(),id).loginToken!==sessionId)throw new Error("This sign-in attempt is no longer active. Start sign-in again.");
  return this.logins.submit(id,sessionId,code);
 }
 async cancelLogin(paseo:PaseoApi,id:string,sessionId?:string){
  await this.ready;
  if(this.startingLogins.has(id))throw new Error("The sign-in terminal is still being prepared. Try again shortly.");
  const account=accountFrom(await this.store.read(),id),token=account.loginToken;
  if(sessionId&&token!==sessionId)throw new Error("This sign-in attempt is no longer active. Start sign-in again.");
  if(!token)return AccountSchema.parse(await this.checkAccount(id));
  if(account.login&&"sessionId" in account.login){
   if(!sessionId)throw new Error("Select the current sign-in attempt before canceling it.");
   if(this.logins.has(id,token))await this.logins.cancel(id,token);
   else{
    let receipt;try{receipt=JSON.parse(await readFile(join(this.store.root,"logins",id+".json"),"utf8"));}catch{throw new Error("The previous sign-in is still stopping. Try canceling again shortly.");}
    if(receipt.loginToken!==token)throw new Error("The previous sign-in is still stopping. Try canceling again shortly.");
   }
   await this.store.change(r=>{const current=accountFrom(r,id);if(current.loginToken===token){current.loginToken=null;current.login=null;}});
   this.usage.invalidate(id);return AccountSchema.parse(await this.checkAccount(id));
  }
  const terminals=account.login&&"terminalId" in account.login?[account.login.terminalId]:(await paseo.terminals.list({cwd:join(this.store.root,"login",id)})).entries.map(t=>t.id);
  for(const terminalId of terminals){const terminal=paseo.terminals.ref(terminalId);if(await terminal.refresh())await terminal.kill();}
  await this.store.change(r=>{const a=accountFrom(r,id);if(a.loginToken===token){a.loginToken=null;a.login=null;}});
  this.usage.invalidate(id);
  return AccountSchema.parse(await this.checkAccount(id));
 }
 private async reconcileLogins(){
  const state=await this.store.read();
  for(const account of state.accounts.filter(a=>a.loginToken)){
   if(account.login&&"sessionId" in account.login&&this.logins.has(account.id,account.login.sessionId))continue;
   try{
    const receipt=JSON.parse(await readFile(join(this.store.root,"logins",account.id+".json"),"utf8"));
    if(receipt.loginToken===account.loginToken)await this.finishLogin(account.id);
   }catch{/* Pending login remains reserved; the UI can still check explicitly. */}
  }
 }
 async finishLogin(id:string) {
  const before=accountFrom(await this.store.read(),id);
  if(before.login&&"sessionId" in before.login&&this.logins.has(id,before.login.sessionId))throw new Error("Sign-in is still in progress. Continue in the sign-in dialog.");
  if(before.loginToken){
   let receipt;try{receipt=JSON.parse(await readFile(join(this.store.root,"logins",id+".json"),"utf8"));}catch{throw new Error("Sign-in in the terminal has not finished yet.");}
   if(receipt.loginToken!==before.loginToken)throw new Error("Sign-in in the terminal has not finished yet.");
   await this.store.change(r=>{const a=accountFrom(r,id);if(a.loginToken===before.loginToken){a.loginToken=null;a.login=null;}});
  }
  const account=await this.checkAccount(id);
  if(account.kind!=="apiKey")void this.usage.refresh(id).catch(()=>{});
  return AccountSchema.parse(account);
 }
 async remove(id:string,paseo?:PaseoApi) {
  await this.ready;
  if(paseo)await this.reconcileDeletedAgents(paseo);
  const account=accountFrom(await this.store.read(),id);
  await this.store.remove(id,async(account,state)=>{
   if(account.loginToken)throw new Error("Finish signing in in the terminal first.");
   if(!/^[A-Za-z0-9_-]+$/.test(id)||resolve(account.home)!==join(this.store.root,"accounts",id,account.provider))throw new Error("Invalid profile path.");
   const root=await realpath(this.store.root),paths:string[]=[];
   for(const [directory,name] of [["accounts",id],["login",id],["logins",`${id}.json`],["keys",id]]){
    const parent=join(this.store.root,directory);
    try{if(!(await lstat(parent)).isDirectory()||await realpath(parent)!==join(root,directory))throw new Error("The plugin directory has been redirected; cleanup was refused.");paths.push(join(parent,name));}
    catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
   }
   if(account.kind!=="apiKey")await removeAccountCredentials(account,state);
   for(const path of paths)await rm(path,{recursive:true,force:true});
  });
  await this.usage.invalidate(id);
  this.credentialVersions.delete(account.id);this.credentialProofs.delete(account.id);this.renewals.delete(account.id);
 }
 async integration(paseo:PaseoApi,enabled:boolean) {
  await this.ready;
  if(this.applying.size||this.integrationChanging)throw new Error("Wait for the integration or account change to finish.");
  this.integrationChanging=true;
  try{
   if(enabled){
    // Bindings parked by disabling still name their old account: the launcher would start them on it again, and the
    // account stays reserved, so it can never sign in again or be removed. Each is settled before Paseo runs the launcher
    // again, so a launch that overlaps this reads the account the binding ends on.
    let resumed=new Map<string,ParkedLaunch>();
    await installIntegration(paseo,this.store,async providers=>{
     resumed=await this.planParked(providers);
    });
    // Keep the prepared launch account if enabling throws. A retry checks live receipts again.
    await this.store.change(r=>{for(const b of r.bindings){
     const plan=resumed.get(b.agentId);
     if(!plan||!parked(b)||b.launchToken!==plan.token||b.launchAccountId!==plan.accountId)continue;
     if(!r.integration.enabled||!r.integration.providers.includes(b.provider)){b.launchToken=null;continue;}
     // A CLI still running proves its account; a stopped one is confirmed by the receipt of its next launch.
     if(plan.live){b.currentAccountId=plan.accountId;b.launchToken=null;}
     b.status="ready";b.error=null;
    }});
   }else {await restoreIntegration(paseo,this.store);await this.store.change(r=>{for(const b of r.bindings){b.launchToken=null;if(b.currentAccountId!==`system-${b.provider}`){b.pendingAccountId=b.pendingAccountId??b.currentAccountId??b.launchAccountId;b.currentAccountId=null;b.status="error";b.error=INTEGRATION_DISABLED;}}});}
   return this.store.snapshot();
  }finally{this.integrationChanging=false;}
 }
 /** Settles each parked binding while integration is still off, so no launcher reads it halfway. One whose last CLI still
  * runs, an idle chat included, stays on the account that CLI uses. One whose CLI stopped moves to the system CLI the
  * disable promised; its pending account was derived from the old one, not chosen. Anything unclear stays parked. */
 private async planParked(providers:readonly Provider[]){
  const plans=new Map<string,ParkedLaunch>();
  const state=await this.store.read(),runs=new Map<string,string|null>();
  for(const b of state.bindings){if(!parked(b)||!providers.includes(b.provider))continue;const run=await this.runningAccount(b.agentId);if(run!==undefined)runs.set(b.agentId,run);}
  await this.store.change(r=>{for(const b of r.bindings){
   if(!runs.has(b.agentId)||!parked(b))continue;
   const running=runs.get(b.agentId)!,live=running!==null,accountId=running??`system-${b.provider}`;
   if(!r.accounts.some(a=>a.id===accountId&&a.provider===b.provider))continue;
   // A live chat keeps a pending choice of another account; a stopped one restarts on the system CLI.
   b.pendingAccountId=live&&b.pendingAccountId!==accountId?b.pendingAccountId:null;
   b.launchAccountId=accountId;b.launchToken=live?null:randomUUID();
   plans.set(b.agentId,{live,accountId,token:b.launchToken});
  }});
  return plans;
 }
 /** The account the agent's last launched CLI runs on, by its receipt: null when none runs, undefined when unclear. */
 private async runningAccount(agentId:string):Promise<string|null|undefined>{
  let receipt;
  try{receipt=JSON.parse(await readFile(join(this.store.root,"receipts",encodeURIComponent(agentId)+".json"),"utf8"));}
  catch(error){return (error as NodeJS.ErrnoException).code==="ENOENT"?null:undefined;}
  const{pid,at,accountId}=receipt??{};
  if(typeof pid!=="number"||!Number.isInteger(pid)||pid<=0||typeof accountId!=="string"||typeof at!=="string"||!Number.isFinite(Date.parse(at)))return undefined;
  return await receiptProcessRuns(pid,at)?accountId:null;
 }
 switcher(paseo:PaseoApi):SwitchService {
  let service=this.switches.get(paseo);if(service)return service;
  const requireIntegration=async()=>{if(this.integrationChanging)throw new SwitchRefusal("An integration change is still in progress.");await reconcileIntegration(paseo,this.store);if(!(await this.store.read()).integration.enabled)throw new SwitchRefusal("Account integration is no longer active. Check its settings and enable it again.");};
  service=new SwitchService({store:this.store,applying:this.applying,usage:()=>this.usage.list(),checkAccount:async id=>{await requireIntegration();return this.checkAccount(id);},inspect:async(id)=>{
   const result=await paseo.agents.ref(id).refresh();if(!result)throw new SwitchRefusal("Agent not found.");
   const a=result.agent;
   return{provider:a.provider,busy:a.status==="running"||a.status==="initializing"||!!a.activeTurn||a.pendingPermissions.length>0,archived:!!a.archivedAt};
  },reload:async(id)=>{
   await requireIntegration();
   const agent=paseo.agents.ref(id) as {reload?:()=>Promise<unknown>;commands?:()=>Promise<unknown>};
   // A transcript past the rotation threshold is rotated and the idle CLI restarted through the launcher, which
   // resumes the rotated session. Paseo's reload, which replays the whole old transcript, is skipped. Under the threshold nothing changes.
   if(await this.rotateAndRestart(paseo,id))return;
   // From Paseo 0.14 the SDK sends the request the CLI would, with no process to start and no daemon address to find.
   if(agent.reload){
    try{await agent.reload();}
    catch(error){
     console.error(`Native reload of agent ${id} failed: ${stripVTControlCharacters(error instanceof Error?error.message:String(error)).replace(/\s+/g," ").trim().slice(0,500)||"no output"}`);
     throw new SwitchRefusal("The native agent reload failed. Check the agent status and try again.");
    }
   }else{
    const config=JSON.parse(await readFile(join(dirname(this.store.root),"config.json"),"utf8"));
    const listen=config.daemon?.listen;
    if(typeof listen!=="string"||!listen)throw new SwitchRefusal("Could not identify the daemon for reload.");
    const host=listen.replace(/^0\.0\.0\.0:/,"127.0.0.1:");
    const cli=paseoCli();let command=cli.command;
    const reload=(file:string)=>execFileAsync(file,["agent","reload",id,"--json","--host",host],{timeout:120_000,maxBuffer:1024*1024,env:cli.env});
    try{
     // A CLI that could not start reloaded nothing, so `paseo` on PATH can still try. One that ran and failed is not repeated.
     await reload(command).catch(error=>{const code=(error as {code?:unknown}).code;if(command==="paseo"||(code!=="ENOENT"&&code!=="EACCES"))throw error;command="paseo";return reload(command);});
    }
    catch(error){
     // The chat gets the refusal; the cause, which can name local paths, goes only to the plugin log.
     const {code,signal,stderr}=error as {code?:unknown;signal?:unknown;stderr?:unknown};
     console.error(`Native reload of agent ${id} with ${command} failed (${signal?`signal ${signal}`:`code ${code}`}): ${stripVTControlCharacters(String(stderr??"")).replace(/\s+/g," ").trim().slice(0,500)||"no output"}`);
     throw new SwitchRefusal("The native agent reload failed. Check the agent status and try again.");
    }
   }
   // Paseo 0.11 reloads into an idle session and spawns the CLI on first use; listing
   // commands starts it so the launcher can confirm the account. Older hosts already started it.
   if(agent.commands)await agent.commands().catch(()=>{/* The receipt check reports a failed start. */});
  }});
  this.switches.set(paseo,service);return service;
 }
 // Transcript rotation on an account switch. See server/rotation.ts.
 private readonly rotated=new Map<string,RotationRecord>();
 /** The rotation the last switch of this agent made, once: the chat gets one line about it. */
 takeRotation(agentId:string):RotationRecord|undefined{const record=this.rotated.get(agentId);this.rotated.delete(agentId);return record;}
 /** True when the switch was carried out here: the transcript was (or already is) rotated and a CLI was started on it.
  * False leaves the switch to Paseo's native reload, as before. */
 async rotateAndRestart(paseo:PaseoApi,agentId:string):Promise<boolean>{
  const snapshot=await paseo.agents.ref(agentId).refresh().catch(()=>null);
  const agent=snapshot?.agent as {provider?:string;cwd?:string;persistence?:{sessionId?:string|null}|null;runtimeInfo?:{sessionId?:string|null}}|undefined;
  const sessionId=agent?.persistence?.sessionId??agent?.runtimeInfo?.sessionId??null;
  if(!agent||agent.provider!=="claude"||!agent.cwd||!sessionId)return false;
  const state=await this.store.read(),home=state.sourceHomes.claude;
  const existing=await readRedirect(this.store.root,agentId);
  // A redirect from this same session stands until Paseo takes up the new session id on the next turn: no second rotation.
  const reuse=existing?.fromSessionId===sessionId&&await stat(claudeTranscriptPath(home,agent.cwd,existing.toSessionId)).then(()=>true,()=>false);
  if(!reuse){
   const transcript=claudeTranscriptPath(home,agent.cwd,sessionId);
   if(!await needsRotation(transcript))return false;
   const started=Date.now();
   const result=await rotateTranscript(transcript,randomUUID());
   if(!result){console.error(`The transcript of agent ${agentId} is over the rotation threshold but has no compaction boundary; reloading it as before.`);return false;}
   const binding=state.bindings.find(b=>b.agentId===agentId&&b.provider==="claude");
   const record:RotationRecord={at:new Date().toISOString(),agentId,cwd:agent.cwd,fromSessionId:result.fromSessionId,toSessionId:result.toSessionId,fromBytes:result.fromBytes,toBytes:result.toBytes,keptLines:result.keptLines,totalLines:result.totalLines,
    reason:`account swap; transcript ${Math.round(result.fromBytes/1048576)} MB is over the ${Math.round(ROTATE_THRESHOLD_BYTES/1048576)} MB threshold`,fromAccountId:binding?.currentAccountId??null,toAccountId:binding?.launchAccountId??binding?.pendingAccountId??""};
   await recordRotation(this.store.root,record);
   console.log(`Rotated the transcript of agent ${agentId}: ${result.fromSessionId} (${result.fromBytes} bytes) to ${result.toSessionId} (${result.toBytes} bytes, ${result.keptLines} lines) in ${Date.now()-started} ms.`);
   this.rotated.set(agentId,record);
  }
  return this.restartCli(paseo,agentId);
 }
 /** Stops the agent's idle CLI with SIGINT, which Claude answers with a clean exit, so Paseo detaches it as "exited
  * cleanly while idle", then has Paseo start a new one by listing commands. The launcher then reads the binding and the
  * redirect. False, with nothing stopped, when the running CLI cannot be identified as this agent's. */
 private async restartCli(paseo:PaseoApi,agentId:string):Promise<boolean>{
  const receiptPath=join(this.store.root,"receipts",encodeURIComponent(agentId)+".json");
  const readReceipt=async()=>{try{return JSON.parse(await readFile(receiptPath,"utf8")) as {pid?:unknown;at?:unknown};}catch{return{} as {pid?:unknown;at?:unknown};}};
  const before=await readReceipt();
  const pid=typeof before.pid==="number"&&Number.isInteger(before.pid)&&before.pid>0?before.pid:null;
  const alive=(p:number)=>{try{process.kill(p,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==="EPERM";}};
  const wait=async(p:number,ms:number)=>{const end=Date.now()+ms;while(alive(p)&&Date.now()<end)await new Promise(done=>setTimeout(done,100));return !alive(p);};
  if(pid&&await receiptProcessRuns(pid,before.at)){
   let launcher:number|null=null;
   try{
    const environ=(await readFile(`/proc/${pid}/environ`,"utf8")).split("\0");
    if(!environ.includes(`PASEO_AGENT_ID=${agentId}`))return false;
    const ppid=Number((await readFile(`/proc/${pid}/stat`,"utf8")).replace(/^.*\)\s+\S+\s+/,"").split(" ")[0]);
    launcher=Number.isInteger(ppid)&&ppid>1?ppid:null;
   }catch{return false;}
   // Newer Paseo SDKs list the agent's background work; an older one has no such call and the CLI is stopped as it is.
   const work=await (paseo.agents.ref(agentId) as {backgroundWork?:{list:()=>Promise<unknown[]>}}).backgroundWork?.list().catch(()=>null);
   if(work&&work.length)throw new SwitchRefusal("The agent has background work running. Switch once it has finished.");
   process.kill(pid,"SIGINT");
   if(!await wait(pid,20_000))throw new SwitchRefusal("The agent's CLI did not stop for the switch. Check the agent status and try again.");
   if(launcher)await wait(launcher,5_000);
   await new Promise(done=>setTimeout(done,500));
  }
  // The new CLI starts lazily; listing commands starts it. A list that met the old, dead process is tried again.
  const agent=paseo.agents.ref(agentId) as {commands?:()=>Promise<unknown>};
  for(let attempt=0;attempt<3;attempt++){
   await agent.commands?.().catch(()=>{});
   const after=await readReceipt();
   if(after.pid!==before.pid||after.at!==before.at)return true;
   await new Promise(done=>setTimeout(done,1000));
  }
  return true;
 }
 onReading(listener:(snapshot:UsageSnapshot)=>void):()=>void {
  this.readingListeners.add(listener);
  return()=>{this.readingListeners.delete(listener);};
 }
 private notifyReading(snapshot:UsageSnapshot){
  const report=(error:unknown)=>console.error(`Usage listener failed: ${error instanceof Error?error.message:String(error)}`);
  for(const listener of [...this.readingListeners]){
   try{
    const result:unknown=listener(snapshot);
    if(result&&typeof (result as PromiseLike<unknown>).then==="function")void Promise.resolve(result).catch(report);
   }catch(error){report(error);}
  }
 }
 async close(){this.disposed=true;await this.logins.close();await this.usage.close();}
}
