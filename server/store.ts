import { readFile, mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { AccountSchema, BindingSchema, ProviderSchema, type AccountKind, type Provider, type AccountState } from "../shared/contracts";
import { atomicWrite, isMissing } from "./files";

export const StoredAccountSchema = AccountSchema.omit({boundSignIn:true,canRestart:true}).extend({
  profileRevision: z.string().uuid().optional(),
  stagedRevision: z.string().uuid().optional(),
  retiredRevisions: z.array(z.string().uuid().nullable()).optional(),
  home: z.string(), recoveryPrincipal: z.string().nullable().optional(), identityKey: z.string().nullable(), generation: z.number().int(), loginToken:z.string().nullable().default(null), models: z.array(z.string()).nullable().default(null) });
export type StoredAccount = z.infer<typeof StoredAccountSchema>;
export const StoredBindingSchema = BindingSchema.extend({ launchAccountId: z.string().nullable(), launchToken: z.string().nullable(), registrationObserved:z.boolean().default(false), boundAt:z.string().optional(), returnTo: z.string().nullable().default(null) });
export type StoredBinding = z.infer<typeof StoredBindingSchema>;
const CommandsSchema = z.object({ claude: z.array(z.string()).nullable(), codex: z.array(z.string()).nullable() });
export const RegistrySchema = z.object({
 version: z.literal(1), accounts: z.array(StoredAccountSchema), bindings: z.array(StoredBindingSchema),
 defaults: z.object({claude:z.string().nullable(),codex:z.string().nullable()}),
 // Whether a new agent may start on another account when the default would fail; registries before 0.7 had no choice and default to on.
 fallback: z.object({claude:z.boolean(),codex:z.boolean()}).default({claude:true,codex:true}),
 // Whether a chat whose turn ran out of its account's limit switches by itself instead of offering a switch; off unless chosen.
 autoFailover: z.object({claude:z.boolean(),codex:z.boolean()}).default({claude:false,codex:false}),
 // Whether new agents and chats may move to an API key when every subscription is used up; off unless chosen.
 keyFallback: z.object({claude:z.boolean(),codex:z.boolean()}).default({claude:false,codex:false}),
 sourceHomes: z.object({claude:z.string(),codex:z.string()}),
 sourceEnvironment: z.object({claude:z.object({CLAUDE_CONFIG_DIR:z.string().optional(),CLAUDE_SECURESTORAGE_CONFIG_DIR:z.string().optional()}),codex:z.object({CODEX_HOME:z.string().optional()})}).default({claude:{},codex:{}}),
 commands: CommandsSchema, originalCommands: CommandsSchema,
 // Whether discovery found each provider CLI. Registries written before this field assumed both.
 available: z.object({claude:z.boolean(),codex:z.boolean()}).default({claude:true,codex:true}),
 // Providers whose Paseo commands the plugin owns while integration is enabled.
 integration: z.object({enabled:z.boolean(),error:z.string().nullable(),providers:z.array(ProviderSchema).default(["claude","codex"])}),
});
export type Registry = z.infer<typeof RegistrySchema>;
/** A selection for an agent already on another account has not used this profile yet. */
export function profileInUse(state: Registry, id: string): boolean {
  return state.bindings.some(b => b.currentAccountId === id || b.launchAccountId === id ||
    b.returnTo === id || (b.currentAccountId === null && b.pendingAccountId === id));
}

// Only pre-tracking Claude profiles lack the field. A null value records
// incomplete or conflicting evidence and must never fall back to manual linking.
export function needsLinkConfirmation(account: StoredAccount): boolean {
  return account.provider === "claude" && account.kind === "subscription" && account.source === "managed"
    && account.authStatus === "needs_auth" && !account.identityKey && account.recoveryPrincipal === undefined;
}

function publicAccount(state: Registry, account: StoredAccount) {
  const bound = account.source === "managed" && account.kind === "subscription" && profileInUse(state, account.id);
  const mode = account.recoveryPrincipal ? "verify" : needsLinkConfirmation(account) ? "confirm" : "separate";
  return AccountSchema.parse({ ...account, boundSignIn: bound ? mode : undefined, canRestart: account.profileRevision ? true : undefined });
}

export async function readRegistry(root: string): Promise<Registry> {
  return RegistrySchema.parse(JSON.parse(await readFile(join(root, "registry.json"), "utf8")));
}
export function accountFrom(registry: Registry, id: string): StoredAccount {
 const account = registry.accounts.find(a => a.id === id);
 if (!account) throw new Error("Account not found.");
 return account;
}
/** The account an agent runs on as the registry records it: its binding's confirmed account, or for an agent without a
 * binding its provider's Current CLI account. Null while a binding's account is unconfirmed. */
export function boundAccount(registry: Registry, agentId: string, provider: Provider): string | null {
 const bound = registry.bindings.find(b => b.agentId === agentId && b.provider === provider);
 return bound ? bound.currentAccountId : registry.accounts.find(a => a.source === "system" && a.provider === provider)?.id ?? null;
}
/** The binding an agent launches with and the account it launches on: a pending launch wins over the account the agent
 * last ran on. The launcher and the environment Paseo's usage sources read both use it; a different choice in either
 * would have Paseo read one login while the CLI runs on another. Null without a binding. */
export function launchTarget(registry: Registry, agentId: string | undefined, provider: Provider): { binding: StoredBinding | undefined; accountId: string | null } {
 const binding = agentId ? registry.bindings.find(b => b.agentId === agentId && b.provider === provider) : undefined;
 return { binding, accountId: binding?.launchAccountId ?? binding?.currentAccountId ?? null };
}
export class AccountStore {
 private queue: Promise<unknown> = Promise.resolve();
 constructor(readonly root: string) {}
 async initialize(sourceHomes: Registry["sourceHomes"]): Promise<void> {
   await mkdir(this.root, { recursive:true, mode:0o700 });
   try {
    await this.change(state => {
     for (const account of state.accounts) {
      const providerName = account.provider === "claude" ? "Claude" : "Codex";
      // Translate only the original generated label; preserve all user labels.
      if (account.source === "system" && account.label === `Поточний CLI · ${providerName}`) account.label = `Current CLI · ${providerName}`;
     }
    });
    return;
   } catch(error) { if(!isMissing(error)) throw new Error("The account registry is damaged; automatic recovery is disabled."); }
   const now = new Date().toISOString();
   await atomicWrite(join(this.root,"registry.json"),JSON.stringify({
    version:1, sourceHomes, accounts: (["claude","codex"] as const).map(provider=>({
     id:`system-${provider}`,provider,label:`Current CLI · ${provider === "claude"?"Claude":"Codex"}`,
     source:"system",home:sourceHomes[provider],email:null,plan:null,authStatus:"unknown",createdAt:now,identityKey:null,generation:0,
    })), bindings:[], defaults:{claude:null,codex:null}, commands:{claude:null,codex:null},originalCommands:{claude:null,codex:null},integration:{enabled:false,error:null},
   },null,2));
 }
 read(): Promise<Registry> { return readRegistry(this.root); }
 async change<T>(operation:(registry:Registry)=>T|Promise<T>): Promise<T> {
   const task=this.queue.catch(()=>{}).then(async()=>{const registry=await this.read();const before=JSON.stringify(registry);const value=await operation(registry);const validated=RegistrySchema.parse(registry);if(JSON.stringify(validated)!==before)await atomicWrite(join(this.root,"registry.json"),JSON.stringify(validated,null,2));return value;});
   this.queue=task; return task;
 }
 async snapshot():Promise<AccountState> {
   const state=await this.read();
   const status=(provider:Provider)=>({available:state.available[provider],integrated:state.integration.enabled&&state.integration.providers.includes(provider)});
   return { accounts:state.accounts.map(a=>publicAccount(state,a)),bindings:state.bindings.map(b=>BindingSchema.parse(b)),defaults:state.defaults,fallback:state.fallback,autoFailover:state.autoFailover,keyFallback:state.keyFallback,integration:{enabled:state.integration.enabled,error:state.integration.error},providers:{claude:status("claude"),codex:status("codex")} };
 }
 async add(provider:Provider,label:string,kind:AccountKind="subscription"):Promise<StoredAccount> {
   return this.change(state=>{const account:StoredAccount={id:randomUUID(),provider,label:label.trim(),kind,source:"managed",home:"",email:null,plan:null,authStatus:"needs_auth",createdAt:new Date().toISOString(),identityKey:null,generation:0,loginToken:null,models:null};account.home=join(this.root,"accounts",account.id,provider);state.accounts.push(account);return account;});
 }
 async remove(id:string,beforeRemove?:(account:StoredAccount,registry:Registry)=>Promise<void>):Promise<void> {
   await this.change(async state=>{const account=accountFrom(state,id);if(account.source==="system")throw new Error("The current CLI account cannot be removed.");if(state.bindings.some(b=>[b.currentAccountId,b.pendingAccountId,b.launchAccountId].includes(id))||Object.values(state.defaults).includes(id))throw new Error("The account is used by an agent or selected as the default.");await beforeRemove?.(account,state);state.accounts=state.accounts.filter(a=>a.id!==id);});
 }
 async prepare(agentId:string,provider:Provider,accountId:string|null,guard?:(binding:StoredBinding|undefined)=>void):Promise<StoredBinding> {
   return this.change(state=>{
     if(accountId&&accountFrom(state,accountId).provider!==provider)throw new Error("The account belongs to another provider.");
     let binding=state.bindings.find(b=>b.agentId===agentId);
     guard?.(binding);
     if(binding?.status==="switching")throw new Error("An account switch is already in progress.");
     // Paseo 0.19 can retain the same agent ID while changing the provider. The new
     // launch uses the system CLI if the only binding belongs to the previous provider.
     if(!binding||binding.provider!==provider){
       if(binding)state.bindings=state.bindings.filter(item=>item!==binding);
       binding={agentId,provider,currentAccountId:`system-${provider}`,pendingAccountId:null,status:"ready",error:null,launchAccountId:`system-${provider}`,launchToken:null,registrationObserved:true,returnTo:null};
       state.bindings.push(binding);
     }
     // A running process keeps the previous home after recovery. Applying its
     // own account again restarts only this chat through the normal idle guard.
     const restart=accountId&&accountId===binding.currentAccountId&&accountFrom(state,accountId).profileRevision;
     binding.pendingAccountId=accountId===binding.currentAccountId&&!restart?null:accountId;binding.error=null;binding.status="ready";binding.launchToken=null;binding.registrationObserved=true;return binding;
   });
 }
 async updateIdentity(id:string,update:Pick<StoredAccount,"recoveryPrincipal"|"identityKey"|"email"|"plan"|"authStatus">,expected?:Pick<StoredAccount,"generation"|"loginToken">):Promise<StoredAccount> {
   return this.change(state=>{
     const account=accountFrom(state,id);
     if(expected&&(account.generation!==expected.generation||account.loginToken!==expected.loginToken))return account;
     const { recoveryPrincipal, ...status } = update;
     if (account.source === "managed" && account.kind === "subscription" && status.authStatus === "ready") {
       const bound = state.bindings.some(binding =>
         [binding.currentAccountId, binding.launchAccountId, binding.pendingAccountId, binding.returnTo].includes(id));
       // A bound legacy account has no evidence of the original person. Later
       // checks must never enroll a different person on behalf of existing chats.
       if (!bound) account.recoveryPrincipal = recoveryPrincipal ?? null;
       else if (account.recoveryPrincipal && account.recoveryPrincipal !== recoveryPrincipal)
         account.recoveryPrincipal = null;
     }
     if(account.identityKey!==status.identityKey)account.generation++;
     Object.assign(account,status);
     return account;
   });
 }
}
