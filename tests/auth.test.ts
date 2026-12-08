import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { UsageError } from "../server/usage";
import type { Registry, StoredAccount } from "../server/store";

const boundary=vi.hoisted(()=>({status:vi.fn(),credentials:vi.fn()}));
vi.mock("node:child_process",async original=>({...await original<typeof import("node:child_process")>(),execFile:boundary.status}));
vi.mock("../server/usage/claude",async original=>({...await original<typeof import("../server/usage/claude")>(),readClaudeCredentials:boundary.credentials}));
const {probeAccount}=await import("../server/auth");
const account={id:"system-claude",provider:"claude",source:"system",home:join(homedir(),".claude"),identityKey:"known",generation:1} as StoredAccount;
const registry={available:{claude:true},commands:{claude:["fixture-cli"]},sourceEnvironment:{claude:{}}} as unknown as Registry;

beforeEach(()=>{
  vi.resetAllMocks();
  boundary.status.mockImplementation((_command,_args,_options,callback)=>callback({code:1},JSON.stringify({loggedIn:false,authMethod:"none"}),""));
});

describe("Claude sign-in with inaccessible credentials",()=>{
  it("does not treat the CLI's loggedIn:false as sign-out when Keychain is inaccessible",async()=>{
    boundary.credentials.mockRejectedValue(new UsageError("unavailable","keychain_unavailable"));
    expect(await probeAccount(account,registry)).toMatchObject({authStatus:"error"});
    expect(boundary.credentials).toHaveBeenCalledWith(expect.objectContaining({home:account.home}));
  });
  it("still requires sign-in when credentials are definitely absent",async()=>{
    boundary.credentials.mockRejectedValue(new UsageError("needs_auth","missing_credentials"));
    expect(await probeAccount(account,registry)).toMatchObject({authStatus:"needs_auth"});
  });
  it("classifies inaccessible credentials even if a CLI exits zero with loggedIn:false",async()=>{
    boundary.status.mockImplementation((_command,_args,_options,callback)=>callback(null,JSON.stringify({loggedIn:false,authMethod:"none"}),""));
    boundary.credentials.mockRejectedValue(new UsageError("unavailable","keychain_unavailable"));
    expect(await probeAccount(account,registry)).toMatchObject({authStatus:"error"});
  });
  it("requires the official CLI probe to succeed even when stored tokens are readable",async()=>{
    boundary.credentials.mockResolvedValue({source:"file",raw:"fixture"});
    expect(await probeAccount(account,registry)).toMatchObject({authStatus:"needs_auth"});
  });
  it("recovers when the CLI can read its sign-in again",async()=>{
    boundary.status.mockImplementation((_command,_args,_options,callback)=>callback(null,JSON.stringify({loggedIn:true,authMethod:"claude.ai",email:"user@example.test",subscriptionType:"max"}),""));
    expect(await probeAccount(account,registry)).toMatchObject({authStatus:"ready",email:"user@example.test",plan:"max"});
    expect(boundary.credentials).not.toHaveBeenCalled();
  });
});

it("distinguishes Codex workspace members and refuses incomplete recovery evidence", async () => {
  const home = await mkdtemp(join(tmpdir(), "codex-member-"));
  const profile = {...account, id:"system-codex", provider:"codex" as const, home};
  const state = {...registry, available:{...registry.available,codex:true}, commands:{...registry.commands,codex:["fixture-cli"]}};
  boundary.status.mockImplementation((_command,_args,_options,callback)=>callback(null,"Logged in using ChatGPT",""));
  async function check(user: string | null, workspace: string, idUser = user) {
    const claims = {"https://api.openai.com/auth":{chatgpt_user_id:user,chatgpt_account_id:workspace}};
    const token = "test."+Buffer.from(JSON.stringify(claims)).toString("base64url")+".fixture";
    await writeFile(join(home,"auth.json"), JSON.stringify({tokens:{account_id:"workspace",id_token:"test."+Buffer.from(JSON.stringify({"https://api.openai.com/auth":{chatgpt_user_id:idUser,chatgpt_account_id:workspace}})).toString("base64url")+".fixture",access_token:token}}));
    return probeAccount(profile,state);
  }
  try {
    const first = await check("member-a","workspace"), second = await check("member-b","workspace");
    expect(first.identityKey).toBe(second.identityKey);
    expect(first.recoveryPrincipal).toMatch(/^codex:[a-f0-9]{64}$/);
    expect(second.recoveryPrincipal).toMatch(/^codex:[a-f0-9]{64}$/);
    expect(first.recoveryPrincipal).not.toBe(second.recoveryPrincipal);
    expect((await check("member-a","workspace","member-b")).recoveryPrincipal).toBeNull();
    expect((await check(null,"workspace")).recoveryPrincipal).toBeNull();
    expect((await check("member-a","other-workspace")).recoveryPrincipal).toBeNull();
  } finally { await rm(home,{recursive:true,force:true}); }
});
