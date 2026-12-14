import { afterEach, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeProjectName, parseClaudeQuota } from "../server/claude-quota";
import { terminalId, verifiedLimit } from "../server/turn-limit";
import type { PaseoApi } from "../server/paseo-api";

const sessionId="52a64f65-dc40-4028-b90f-92b48f8fd3b3";
const messageId="msg_test";
const now=Date.now();
const prompt={type:"user",uuid:"ad15788f-71a3-47d9-88f4-5d41287728a6",parentUuid:null,
  sessionId,timestamp:new Date(now-500).toISOString(),message:{role:"user",content:"Help"}};
const error={type:"assistant",uuid:"aa857e69-973b-49a6-a57e-606ef86df1d3",parentUuid:prompt.uuid,
  sessionId,timestamp:new Date(now).toISOString(),message:{id:messageId,content:"You've hit your 5-hour limit"},
  isApiErrorMessage:true,error:"rate_limit",apiError:"usage_limit_reached"};
const encode=(...entries:unknown[])=>entries.map(e=>JSON.stringify(e)).join("\n")+"\n";
const input={sessionId,messageId,startedAt:now-1000,endedAt:now+500};
const entry={provider:"claude",turnId:"t",seqEnd:2,item:{type:"assistant_message",messageId}};
const page={agentId:"a",direction:"tail",hasNewer:false,gap:false,reset:false,staleCursor:false,error:null,entries:[entry]};
let root:string|undefined;
afterEach(async()=>{if(root)await rm(root,{recursive:true,force:true});root=undefined;});

it("rejects quoted text, other sessions, old errors and partial records",()=>{
  expect(parseClaudeQuota(encode(prompt,error),input)?.errorId).toBe(error.uuid);
  for(const patch of [{isApiErrorMessage:false},{error:"unknown"},{sessionId:"other"},{apiError:"overloaded"},{timestamp:new Date(now-3000).toISOString()}]){
    expect(parseClaudeQuota(encode(prompt,{...error,...patch}),input)).toBeNull();
  }
  expect(parseClaudeQuota(encode(prompt,error).trim(),input)).toBeNull();
  expect(parseClaudeQuota(encode(prompt,error),{...input,messageId:"other"})).toBeNull();
});
it("requires the unambiguous final Claude message of this exact turn",()=>{
  expect(terminalId(page,"a","t")).toBe(messageId);
  for(const patch of [{gap:true},{hasNewer:true},{agentId:"b"},{entries:[entry,entry]},
    {entries:[entry,{...entry,seqEnd:3,item:{type:"user_message"}}]}]){
    expect(terminalId({...page,...patch},"a","t")).toBeNull();
  }
  expect(terminalId(page,"a","later")).toBeNull();
});
it("rechecks activity and session after quota refresh",async()=>{
  root=await realpath(await mkdtemp(join(tmpdir(),"quota-")));
  const dir=join(root,"projects",claudeProjectName(root));
  await mkdir(dir,{recursive:true});
  await writeFile(join(dir,sessionId+".jsonl"),encode(prompt,error));
  const agent={provider:"claude",cwd:root,persistence:{sessionId},activeTurn:false};
  const paseo={agents:{ref:()=>({timeline:{refetch:async()=>page},refresh:async()=>({agent})})}} as unknown as PaseoApi;
  const verify=await verifiedLimit(paseo,"a","t",root);
  expect(await verify?.()).toBe(true);
  agent.activeTurn=true;
  expect(await verify?.()).toBe(false);
  agent.activeTurn=false;
  agent.persistence.sessionId="new";
  expect(await verify?.()).toBe(false);
});
