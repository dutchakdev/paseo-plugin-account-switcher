import { z } from "zod";

/** A plugin row in an agent's timeline recording which account it runs on and why. */
export const ACCOUNT_NOTE_KIND = "account-note";
export const ACCOUNT_NOTE_VERSION = 1;

export const AccountNoteSchema = z.object({
  kind: z.enum(["switched", "started", "returned"]),
  from: z.string().nullable(),
  to: z.string(),
  // Why a new agent did not start on the default; null for a switch the user applied or a return from a key.
  reason: z.enum(["exhausted", "model", "sign-in", "unverified", "requested", "key"]).nullable(),
  // The target is an API key account, billed per token. Absent on notes written before this field existed.
  toPaid: z.boolean().optional(),
  // The switch rotated the transcript; the old file's size in MB.
  transcriptMb: z.number().optional(),
});
export type AccountNote = z.infer<typeof AccountNoteSchema>;

const why: Record<NonNullable<AccountNote["reason"]>, (from: string) => string> = {
  exhausted: (from) => `the default ${from} has used up a limit`,
  model: (from) => `the default ${from}'s plan does not offer this agent's model`,
  "sign-in": (from) => `the default ${from} needs sign-in`,
  unverified: (from) => `the default ${from} could not be checked`,
  requested: (from) => `named when the agent was created, instead of the default ${from}`,
  key: () => "every subscription is used up",
};

export const PAID_SUFFIX = " (API key, paid per token)";

export function noteText(note: AccountNote): string {
  const to = note.toPaid ? `${note.to}${PAID_SUFFIX}` : note.to;
  if (note.transcriptMb !== undefined) return `Continued on ${to} in a fresh transcript (previous one was ${note.transcriptMb} MB; full history kept)`;
  if (note.kind === "switched") return note.from ? `Account switched from ${note.from} to ${to}.` : `Account switched to ${to}.`;
  if (note.kind === "returned") return `Back on ${note.to}: its limit reset.`;
  if (note.reason === "key") return `Starting on the API key ${note.to}: ${why.key("")}.`;
  // Written before the CLI confirms its launch, so it says where the agent is starting, not where it started.
  return note.reason && note.from ? `Starting on ${to}: ${why[note.reason](note.from)}.` : `Starting on ${to}.`;
}
