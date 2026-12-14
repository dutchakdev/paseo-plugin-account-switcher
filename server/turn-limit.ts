import { z } from "zod";
import type { PaseoApi } from "./paseo-api";
import { readClaudeQuota } from "./claude-quota";

const Tail = z.object({
  agentId: z.string(), hasNewer: z.literal(false), direction: z.literal("tail"),
  error: z.null(), gap: z.literal(false), staleCursor: z.literal(false), reset: z.literal(false),
  entries: z.array(z.object({
    turnId: z.string().nullish(), provider: z.string(), seqEnd: z.number().int(),
    item: z.object({type: z.string(), messageId: z.string().optional()}),
  })),
});

// The assistant ID links the projected turn to the native record. A quoted
// limit message, an earlier turn or an unrelated provider never qualifies.
export function terminalId(payload: unknown, agentId: string, turnId: string): string | null {
  const page = Tail.safeParse(payload);
  if (!page.success || page.data.agentId !== agentId) return null;
  const entries = page.data.entries;
  const replies = entries.filter(e => e.item.type === "assistant_message").sort((a,b) => b.seqEnd - a.seqEnd);
  const last = replies[0];
  if (!last || !last.item.messageId || last.provider !== "claude" || last.turnId !== turnId) return null;
  if (entries.some(e => e !== last && e.seqEnd >= last.seqEnd &&
    (e.item.type === "assistant_message" || e.item.type === "user_message" || (e.turnId && e.turnId !== turnId)))) return null;
  return last.item.messageId;
}

async function current(paseo: PaseoApi, agentId: string, turnId: string) {
  const ref = paseo.agents.ref(agentId);
  if (typeof ref.timeline?.refetch !== "function") return null;
  const messageId = terminalId(await ref.timeline.refetch({direction:"tail", limit:16}), agentId, turnId);
  if (!messageId) return null;
  const snapshot = await ref.refresh();
  const agent = snapshot?.agent;
  const sessionId = agent?.persistence?.sessionId;
  if (!agent || agent.provider !== "claude" || !sessionId || agent.activeTurn) return null;
  return {sessionId, messageId, cwd:agent.cwd};
}

// This can only request a quota refresh. A successful reading and the existing
// account, extra usage and switch guards still decide whether to offer a move.
export async function verifiedLimit(paseo: PaseoApi, agentId: string, turnId: string, configDir: string) {
  try {
    const turn = await current(paseo, agentId, turnId);
    if (!turn) return null;
    const now = Date.now();
    const evidence = await readClaudeQuota({...turn, configDir, startedAt:now-120_000, endedAt:now});
    if (!evidence) return null;
    return async () => {
      const after = await current(paseo,agentId,turnId).catch(() => null);
      return after?.sessionId === turn.sessionId && after.messageId === turn.messageId;
    };
  } catch { return null; }
}
