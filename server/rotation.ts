// Transcript rotation for an account switch. A Claude transcript keeps every turn ever written, but the CLI only needs
// what follows its last compaction. A chat whose file has grown past ROTATE_THRESHOLD_BYTES makes Paseo's reload read
// and replay all of it, which outlasts the 60 s reload request. On a switch the plugin writes the live part to a new
// session file in the same project directory and the launcher resumes that one instead. The old file is never written to.
import { createReadStream } from "node:fs";
import { appendFile, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Provider } from "../shared/contracts";

/** Replay costs about 0.12 s per MB of transcript, so a switch on a file this size stays well inside the 60 s request. */
export const ROTATE_THRESHOLD_BYTES = 100 * 1024 * 1024;

export type RotationPlan = { boundaryLine: number; keepLines: number[]; totalLines: number };
export type RotationResult = { fromSessionId: string; toSessionId: string; fromPath: string; toPath: string; fromBytes: number; toBytes: number; totalLines: number; keptLines: number; boundaryLine: number };

/** One record per rotation, in rotations.jsonl and in rotations/<agentId>.json (the launcher's redirect). */
export type RotationRecord = { at: string; agentId: string; cwd: string | null; fromSessionId: string; toSessionId: string; fromBytes: number; toBytes: number; keptLines: number; totalLines: number; reason: string; fromAccountId: string | null; toAccountId: string };

const SESSION_ID = /^[0-9a-f-]{36}$/i;

async function* lines(path: string): AsyncGenerator<string> {
  const input = createReadStream(path, { encoding: "utf8", highWaterMark: 1 << 20 });
  const reader = createInterface({ input, crlfDelay: Infinity });
  try { for await (const line of reader) yield line; } finally { reader.close(); input.destroy(); }
}

function parse(line: string): Record<string, unknown> | null {
  try { const value = JSON.parse(line); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; } catch { return null; }
}

/** Pass one: the last compact boundary and the preserved segment its metadata names (the recent turns a partial
 * compaction keeps from before the boundary; Claude relinks them behind the summary). Null when the file has no
 * boundary, or names a preserved segment that cannot be found: rotation is then refused and the switch goes on as before. */
export async function planRotation(path: string): Promise<RotationPlan | null> {
  let index = -1, boundaryLine = -1;
  let preserved: { headUuid: string; tailUuid: string } | null = null;
  // uuid -> [line, parentUuid] for the entries since the latest boundary, and for those between the two latest
  // boundaries: a preserved segment lies just before the boundary that names it.
  let segment = new Map<string, [number, string | null]>(), beforeLast = new Map<string, [number, string | null]>();
  for await (const line of lines(path)) {
    index++;
    if (line.includes("\"compact_boundary\"")) {
      const entry = parse(line);
      if (entry?.type === "system" && entry.subtype === "compact_boundary") {
        boundaryLine = index;
        const meta = (entry.compactMetadata as { preservedSegment?: { headUuid?: unknown; tailUuid?: unknown } } | undefined)?.preservedSegment;
        preserved = meta && typeof meta.headUuid === "string" && typeof meta.tailUuid === "string" ? { headUuid: meta.headUuid, tailUuid: meta.tailUuid } : null;
        beforeLast = segment; segment = new Map();
        continue;
      }
    }
    if (line.includes("\"uuid\":\"")) {
      const entry = parse(line);
      if (entry && typeof entry.uuid === "string") segment.set(entry.uuid, [index, typeof entry.parentUuid === "string" ? entry.parentUuid : null]);
    }
  }
  if (boundaryLine < 0) return null;
  const keepLines: number[] = [];
  if (preserved) {
    const chain: number[] = [];
    let uuid: string | null = preserved.tailUuid;
    for (let guard = 0; uuid && guard < 10_000; guard++) {
      const found = beforeLast.get(uuid);
      if (!found || found[0] >= boundaryLine) return null;
      chain.push(found[0]);
      if (uuid === preserved.headUuid) break;
      uuid = found[1];
    }
    if (uuid !== preserved.headUuid) return null;
    keepLines.push(...chain.sort((a, b) => a - b));
  }
  return { boundaryLine, keepLines, totalLines: index + 1 };
}

/** Writes the rotated transcript: the preserved segment, then the boundary and everything after it, with each entry's
 * top-level sessionId moved to the new session. The new file appears whole (temp file, then rename) or not at all. */
export async function rotateTranscript(fromPath: string, toSessionId: string, plan?: RotationPlan | null): Promise<RotationResult | null> {
  const fromSessionId = basename(fromPath, ".jsonl");
  if (!SESSION_ID.test(toSessionId)) throw new Error("Invalid session id for the rotated transcript.");
  const resolved = plan === undefined ? await planRotation(fromPath) : plan;
  if (!resolved) return null;
  const fromBytes = (await stat(fromPath)).size;
  const toPath = join(dirname(fromPath), `${toSessionId}.jsonl`);
  const temp = `${toPath}.rotating.tmp`;
  const keep = new Set(resolved.keepLines);
  const file = await open(temp, "wx", 0o600);
  let kept = 0, index = -1;
  try {
    let buffer = "";
    for await (const line of lines(fromPath)) {
      index++;
      if (index < resolved.boundaryLine && !keep.has(index)) continue;
      if (index >= resolved.totalLines) break;
      const entry = parse(line);
      let out = line;
      if (entry && entry.sessionId === fromSessionId) { entry.sessionId = toSessionId; out = JSON.stringify(entry); }
      buffer += out + "\n"; kept++;
      if (buffer.length > 1 << 20) { await file.write(buffer); buffer = ""; }
    }
    if (buffer) await file.write(buffer);
    await file.sync();
  } catch (error) { await file.close().catch(() => {}); await rm(temp, { force: true }); throw error; }
  await file.close();
  try { await rename(temp, toPath); } catch (error) { await rm(temp, { force: true }); throw error; }
  const toBytes = (await stat(toPath)).size;
  return { fromSessionId, toSessionId, fromPath, toPath, fromBytes, toBytes, totalLines: resolved.totalLines, keptLines: kept, boundaryLine: resolved.boundaryLine };
}

/** The directory Claude keeps a working directory's transcripts in: <config>/projects/<cwd with every non-alphanumeric as "-">. */
export function claudeProjectDirectory(configDir: string, cwd: string): string {
  return join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
}

/** The transcript a Claude session writes: <config>/projects/<cwd with every non-alphanumeric as "-">/<session>.jsonl. */
export function claudeTranscriptPath(configDir: string, cwd: string, sessionId: string): string {
  return join(claudeProjectDirectory(configDir, cwd), `${sessionId}.jsonl`);
}

/** Whether a transcript is large enough to rotate on a switch. Missing or unreadable means no. */
export async function needsRotation(path: string, threshold = ROTATE_THRESHOLD_BYTES): Promise<boolean> {
  try { return (await stat(path)).size > threshold; } catch { return false; }
}

/** The launcher's redirect for an agent: rotations/<agentId>.json names the session to resume in place of the one
 * Paseo asks for. Kept until Paseo has taken up the new session id; harmless after that. */
export function redirectPath(root: string, agentId: string): string { return join(root, "rotations", `${encodeURIComponent(agentId)}.json`); }

export async function recordRotation(root: string, record: RotationRecord): Promise<void> {
  await mkdir(join(root, "rotations"), { recursive: true, mode: 0o700 });
  const path = redirectPath(root, record.agentId), temp = `${path}.tmp`;
  const file = await open(temp, "w", 0o600);
  try { await file.writeFile(JSON.stringify(record)); await file.sync(); } finally { await file.close(); }
  await rename(temp, path);
  await appendFile(join(root, "rotations.jsonl"), JSON.stringify(record) + "\n", { mode: 0o600 });
}

/** Read the agent's redirect; null when there is none or it is unreadable. */
export async function readRedirect(root: string, agentId: string): Promise<RotationRecord | null> {
  try {
    const value = JSON.parse(await readFile(redirectPath(root, agentId), "utf8"));
    return value && value.agentId === agentId && typeof value.fromSessionId === "string" && typeof value.toSessionId === "string" ? value as RotationRecord : null;
  } catch { return null; }
}

/** The launcher's Claude arguments with `--resume=<old>` (or `--resume <old>`) pointing at the rotated session, when the
 * agent has a redirect whose session file exists in the agent's project directory. Anything unclear returns the arguments as they came. */
export async function redirectedArgs(root: string, agentId: string, sourceHome: string, cwd: string, args: string[]): Promise<string[]> {
  const redirect = await readRedirect(root, agentId);
  if (!redirect || !SESSION_ID.test(redirect.toSessionId)) return args;
  try { await stat(claudeTranscriptPath(sourceHome, cwd, redirect.toSessionId)); } catch { return args; }
  const { fromSessionId, toSessionId } = redirect;
  return args.map((arg, i) => arg === `--resume=${fromSessionId}` ? `--resume=${toSessionId}` : (args[i - 1] === "--resume" || args[i - 1] === "-r") && arg === fromSessionId ? toSessionId : arg);
}

/** The environment for a Current CLI (system) account when the provider CLI restarts without a reload: it must not keep
 * the config directory of a managed profile that the session was first opened with. */
export function systemAccountEnv(provider: Provider, root: string, env: NodeJS.ProcessEnv, sourceEnvironment: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const managed = join(root, "accounts") + sep, out = { ...env };
  for (const key of provider === "claude" ? ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"] : ["CODEX_HOME"]) {
    const value = out[key];
    if (typeof value !== "string" || !(resolve(value) + sep).startsWith(managed)) continue;
    const original = sourceEnvironment[key];
    if (typeof original === "string") out[key] = original; else delete out[key];
  }
  return out;
}
