import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../server/store";
import { launcherPath, writeLaunchers } from "../server/integration";
import { ROTATE_THRESHOLD_BYTES, claudeTranscriptPath, needsRotation, recordRotation, redirectedArgs, rotateTranscript, systemAccountEnv, type RotationRecord } from "../server/rotation";
import { noteText } from "../shared/timeline";

const OLD = "11111111-1111-4111-8111-111111111111", NEW = "22222222-2222-4222-8222-222222222222";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const tmp = async () => { const dir = await mkdtemp(join(tmpdir(), "rotation test ")); roots.push(dir); return dir; };
const sha = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
const line = (o: object) => JSON.stringify(o);
const message = (uuid: string, parentUuid: string | null, text: string, extra: object = {}) => line({ parentUuid, isSidechain: false, type: "user", message: { role: "user", content: text }, uuid, sessionId: OLD, ...extra });
const boundary = (uuid: string, preserved: object | null) => line({ parentUuid: null, logicalParentUuid: "x", type: "system", subtype: "compact_boundary", content: "Conversation compacted", uuid, sessionId: OLD, compactMetadata: { trigger: "auto", ...(preserved ? { preservedSegment: preserved } : {}) } });

// Two compactions; the last keeps a preserved segment p1..p3 from before it.
async function transcript(dir: string, { preserved = true, boundaries = true } = {}) {
  const rows = [
    message("a1", null, "old turn 1"), message("a2", "a1", "old turn 2"),
    ...(boundaries ? [boundary("b1", null), message("s1", "b1", "summary one", { isCompactSummary: true })] : []),
    message("m1", "s1", "middle"), message("p1", "m1", "preserved head"), message("p2", "p1", "preserved mid"), message("p3", "p2", "preserved tail"),
    line({ type: "custom-title", customTitle: "x", sessionId: OLD }),
    ...(boundaries ? [boundary("b2", preserved ? { headUuid: "p1", anchorUuid: "s2", tailUuid: "p3" } : null), message("s2", "b2", "summary two", { isCompactSummary: true })] : []),
    message("n1", "s2", `latest, mentions ${OLD} in text`), line({ type: "last-prompt", lastPrompt: "hi", sessionId: OLD }),
  ];
  const path = join(dir, `${OLD}.jsonl`);
  await writeFile(path, rows.join("\n") + "\n");
  return path;
}

describe("when a transcript is rotated", () => {
  it("only a transcript larger than the threshold rotates, and a missing file does not", async () => {
    const dir = await tmp(), path = join(dir, "t.jsonl");
    await writeFile(path, "x".repeat(1000));
    expect(await needsRotation(path, 999)).toBe(true);
    expect(await needsRotation(path, 1000)).toBe(false);
    expect(await needsRotation(join(dir, "missing.jsonl"), 0)).toBe(false);
    expect(ROTATE_THRESHOLD_BYTES).toBe(100 * 1024 * 1024);
  });
  it("follows Claude's project directory naming", () => {
    expect(claudeTranscriptPath("/h/.claude", "/work/my project", OLD)).toBe(`/h/.claude/projects/-work-my-project/${OLD}.jsonl`);
  });
});

describe("the rotated transcript", () => {
  it("keeps the preserved segment and everything from the last boundary under the new session id, and leaves the old file alone", async () => {
    const dir = await tmp(), path = await transcript(dir), before = await sha(path);
    const result = (await rotateTranscript(path, NEW))!;
    expect(await sha(path)).toBe(before);
    expect(result.toPath).toBe(join(dir, `${NEW}.jsonl`));
    expect((await stat(result.toPath)).mode & 0o777).toBe(0o600);
    const rows = (await readFile(result.toPath, "utf8")).trim().split("\n").map(l => JSON.parse(l));
    expect(rows.map(r => r.uuid ?? r.type)).toEqual(["p1", "p2", "p3", "b2", "s2", "n1", "last-prompt"]);
    expect(rows.every(r => r.sessionId === NEW)).toBe(true);
    expect(rows[5].message.content).toContain(OLD);
    const uuids = new Set(rows.map(r => r.uuid).filter(Boolean));
    for (const r of rows.slice(1)) if (r.uuid && r.parentUuid) expect(uuids.has(r.parentUuid)).toBe(true);
    expect(rows.find(r => r.subtype === "compact_boundary").parentUuid).toBeNull();
    expect(result.keptLines).toBe(7);
    expect(result.fromBytes).toBe((await stat(path)).size);
  });
  it("is not written without a compaction boundary", async () => {
    const dir = await tmp(), path = await transcript(dir, { boundaries: false });
    expect(await rotateTranscript(path, NEW)).toBeNull();
    await expect(stat(join(dir, `${NEW}.jsonl`))).rejects.toThrow();
  });
  it("is refused when the preserved segment cannot be found", async () => {
    const dir = await tmp(), path = await transcript(dir);
    await writeFile(path, (await readFile(path, "utf8")).replace(`"uuid":"p2"`, `"uuid":"gone"`));
    expect(await rotateTranscript(path, NEW)).toBeNull();
  });
  it("is refused for a session id that is not one", async () => {
    const dir = await tmp(), path = await transcript(dir);
    await expect(rotateTranscript(path, "../escape")).rejects.toThrow("Invalid session id");
  });
});

describe("the chat line for a rotation", () => {
  it("names the size of the previous transcript and says the history is kept", () => {
    expect(noteText({ kind: "switched", from: "Work", to: "Second", reason: null, transcriptMb: 635 })).toBe("Continued on Second in a fresh transcript (previous one was 635 MB; full history kept)");
    expect(noteText({ kind: "switched", from: "A", to: "B", reason: null })).toBe("Account switched from A to B.");
  });
});

const record = (root: string): RotationRecord => ({ at: "2026-01-01T00:00:00.000Z", agentId: "agent-1", cwd: null, fromSessionId: OLD, toSessionId: NEW, fromBytes: 1, toBytes: 1, keptLines: 1, totalLines: 2, reason: "test", fromAccountId: null, toAccountId: "system-claude" });

describe("resuming the rotated session", () => {
  async function redirected(file: boolean) {
    const root = await tmp(), home = join(root, "home"), cwd = join(root, "work dir");
    await mkdir(cwd, { recursive: true });
    await recordRotation(root, record(root));
    if (file) { await mkdir(join(home, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")), { recursive: true }); await writeFile(claudeTranscriptPath(home, cwd, NEW), "{}\n"); }
    return { root, home, cwd };
  }
  it("swaps the old session id in --resume=<id> and in --resume <id>", async () => {
    const { root, home, cwd } = await redirected(true);
    expect(await redirectedArgs(root, "agent-1", home, cwd, ["--verbose", `--resume=${OLD}`, "--model=x"])).toEqual(["--verbose", `--resume=${NEW}`, "--model=x"]);
    expect(await redirectedArgs(root, "agent-1", home, cwd, ["--resume", OLD])).toEqual(["--resume", NEW]);
  });
  it("leaves the arguments alone without a redirect, for another agent, or while the rotated file is missing", async () => {
    const { root, home, cwd } = await redirected(true), args = [`--resume=${OLD}`];
    expect(await redirectedArgs(root, "agent-2", home, cwd, args)).toEqual(args);
    const missing = await redirected(false);
    expect(await redirectedArgs(missing.root, "agent-1", missing.home, missing.cwd, args)).toEqual(args);
  });
  it("keeps a Current CLI account off the config directory of the managed profile the session was opened with", () => {
    const root = "/plugin";
    expect(systemAccountEnv("claude", root, { CLAUDE_CONFIG_DIR: "/plugin/accounts/work/claude", KEEP: "1" }, {})).toEqual({ KEEP: "1" });
    expect(systemAccountEnv("claude", root, { CLAUDE_CONFIG_DIR: "/plugin/accounts/work/claude" }, { CLAUDE_CONFIG_DIR: "/home/u/.claude" })).toEqual({ CLAUDE_CONFIG_DIR: "/home/u/.claude" });
    expect(systemAccountEnv("claude", root, { CLAUDE_CONFIG_DIR: "/elsewhere/.claude" }, {})).toEqual({ CLAUDE_CONFIG_DIR: "/elsewhere/.claude" });
  });
});

// The built launcher bundle against a fake provider CLI that prints its arguments and config directory.
describe("the launcher of a rotated agent", () => {
  async function launch({ redirect = true, rotatedFile = true } = {}) {
    const root = await tmp(), cwd = join(root, "work dir"), cli = join(root, "fake cli.cjs"), home = join(root, "source claude");
    await mkdir(cwd, { recursive: true });
    const store = new AccountStore(root);
    await store.initialize({ claude: home, codex: join(root, "source codex") });
    await writeFile(cli, "console.log(JSON.stringify({ args: process.argv.slice(2), config: process.env.CLAUDE_CONFIG_DIR ?? null }));\n");
    await store.change(registry => {
      registry.commands = { claude: [process.execPath, cli], codex: null };
      registry.bindings.push({ agentId: "agent-1", provider: "claude", currentAccountId: "system-claude", pendingAccountId: null, launchAccountId: "system-claude", launchToken: "token", status: "ready", error: null, registrationObserved: true, returnTo: null });
    });
    await writeLaunchers(store);
    if (redirect) await recordRotation(root, record(root));
    if (rotatedFile) { await mkdir(join(home, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")), { recursive: true }); await writeFile(claudeTranscriptPath(home, cwd, NEW), "{}\n"); }
    const env = { PATH: process.env.PATH, PASEO_AGENT_ID: "agent-1", CLAUDE_CONFIG_DIR: join(root, "accounts", "work", "claude") };
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(launcherPath(root, "claude"), ["--verbose", `--resume=${OLD}`, "--model=x"], { cwd, env });
      let out = ""; child.stdout.on("data", data => { out += data; }); child.on("error", reject); child.on("close", () => resolve(out));
    });
    return JSON.parse(stdout) as { args: string[]; config: string | null };
  }
  it("resumes the rotated session, on the Current CLI login and not the managed profile", async () => {
    expect(await launch()).toEqual({ args: ["--verbose", `--resume=${NEW}`, "--model=x"], config: null });
  });
  it("passes the arguments as Paseo gave them without a redirect or without the rotated file on disk", async () => {
    expect((await launch({ redirect: false })).args).toEqual(["--verbose", `--resume=${OLD}`, "--model=x"]);
    expect((await launch({ rotatedFile: false })).args).toEqual(["--verbose", `--resume=${OLD}`, "--model=x"]);
  });
});
