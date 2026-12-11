import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkApiKey,
  keyFile,
  keyHint,
  keyIdentity,
  readCodexKey,
  readKeyFile,
  removeKeyFile,
  writeCodexKey,
  writeKeyFile,
} from "../server/api-keys";

const KEY = "sk-test-FAKE0000000000001234";
const OTHER_KEY = "sk-test-FAKE9999999999995678";
const dirs: string[] = [];

async function tempDir(prefix = "account-switcher-api-keys-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

type FakeReply = { status: number; body?: unknown; rawBody?: string };
type FakeFetch = typeof fetch & {
  calls: Array<{ url: string; method?: string; headers: Record<string, string>; signal?: AbortSignal | null }>;
};

function normalizeHeaders(headers: RequestInit["headers"]): Record<string, string> {
  if (!headers) return {};
  if (headers instanceof Headers) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  return { ...headers };
}

function fakeFetch(replies: FakeReply[]): FakeFetch {
  const calls: FakeFetch["calls"] = [];
  let index = 0;
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, method: init?.method, headers: normalizeHeaders(init?.headers), signal: init?.signal });
    const reply = replies[Math.min(index++, replies.length - 1)]!;
    const text = reply.rawBody !== undefined ? reply.rawBody : reply.body !== undefined ? JSON.stringify(reply.body) : "";
    return new Response(text, { status: reply.status });
  }) as FakeFetch;
  impl.calls = calls;
  return impl;
}

function failingFetch(): typeof fetch {
  return (async () => {
    throw new Error("network down");
  }) as typeof fetch;
}

function hangingFetch(): typeof fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    await new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    return new Response("", { status: 200 });
  }) as typeof fetch;
}

async function writeFakeCli(dir: string, script: string): Promise<string> {
  const path = join(dir, "fake-codex");
  await writeFile(path, `#!/usr/bin/env node\n${script}`, { mode: 0o755 });
  await chmod(path, 0o755);
  return path;
}

describe("API key validation and storage", () => {
  it("accepts a key the provider lists models for, across pages", async () => {
    const fetch = fakeFetch([
      { status: 200, body: { data: [{ id: "claude-a" }], has_more: true, last_id: "claude-a" } },
      { status: 200, body: { data: [{ id: "claude-b" }], has_more: false, last_id: "claude-b" } },
    ]);
    expect(await checkApiKey("claude", KEY, fetch)).toEqual({ status: "ready", models: ["claude-a", "claude-b"] });
    expect(fetch.calls).toHaveLength(2);
    expect(fetch.calls[0].url).toBe("https://api.anthropic.com/v1/models?limit=1000");
    expect(fetch.calls[0].headers["x-api-key"]).toBe(KEY);
    expect(fetch.calls[0].headers["anthropic-version"]).toBe("2023-06-01");
    expect(fetch.calls[1].url).toContain("after_id=claude-a");
  });

  it("caps Anthropic pagination at 5 pages", async () => {
    const fetch = fakeFetch([
      { status: 200, body: { data: [{ id: "m1" }], has_more: true, last_id: "m1" } },
      { status: 200, body: { data: [{ id: "m2" }], has_more: true, last_id: "m2" } },
      { status: 200, body: { data: [{ id: "m3" }], has_more: true, last_id: "m3" } },
      { status: 200, body: { data: [{ id: "m4" }], has_more: true, last_id: "m4" } },
      { status: 200, body: { data: [{ id: "m5" }], has_more: true, last_id: "m5" } },
      { status: 200, body: { data: [{ id: "m6" }], has_more: false, last_id: "m6" } },
    ]);
    expect(await checkApiKey("claude", KEY, fetch)).toEqual({ status: "ready", models: ["m1", "m2", "m3", "m4", "m5"] });
    expect(fetch.calls).toHaveLength(5);
  });

  it("accepts a Codex key against the OpenAI models endpoint", async () => {
    const fetch = fakeFetch([{ status: 200, body: { data: [{ id: "gpt-5" }, { id: "o4-mini" }] } }]);
    expect(await checkApiKey("codex", KEY, fetch)).toEqual({ status: "ready", models: ["gpt-5", "o4-mini"] });
    expect(fetch.calls).toHaveLength(1);
    expect(fetch.calls[0].url).toBe("https://api.openai.com/v1/models");
    expect(fetch.calls[0].headers.Authorization).toBe(`Bearer ${KEY}`);
  });

  it("tells a rejected key from one it could not check", async () => {
    expect(await checkApiKey("codex", KEY, fakeFetch([{ status: 401 }]))).toEqual({ status: "rejected" });
    expect(await checkApiKey("codex", KEY, fakeFetch([{ status: 403 }]))).toEqual({ status: "rejected" });
    expect(await checkApiKey("claude", KEY, fakeFetch([{ status: 401 }]))).toEqual({ status: "rejected" });
    expect(await checkApiKey("claude", KEY, fakeFetch([{ status: 403 }]))).toEqual({ status: "rejected" });
    expect(await checkApiKey("codex", KEY, fakeFetch([{ status: 500 }]))).toEqual({ status: "unverified" });
    expect(await checkApiKey("codex", KEY, failingFetch())).toEqual({ status: "unverified" });
    expect(await checkApiKey("codex", KEY, hangingFetch(), 50)).toEqual({ status: "unverified" });
  });

  it("treats a non-JSON or malformed 200 body as unverified instead of throwing", async () => {
    expect(await checkApiKey("claude", KEY, fakeFetch([{ status: 200, rawBody: "<html>ok</html>" }]))).toEqual({ status: "unverified" });
    expect(await checkApiKey("claude", KEY, fakeFetch([{ status: 200, body: { nope: true } }]))).toEqual({ status: "unverified" });
    expect(await checkApiKey("codex", KEY, fakeFetch([{ status: 200, rawBody: "not-json" }]))).toEqual({ status: "unverified" });
    expect(await checkApiKey("codex", KEY, fakeFetch([{ status: 200, body: { data: "not-an-array" } }]))).toEqual({ status: "unverified" });
  });

  it("derives a stable identity and a four-character hint", () => {
    const expected = `apikey:${createHash("sha256").update(KEY).digest("hex").slice(0, 16)}`;
    expect(keyIdentity(KEY)).toMatch(/^apikey:[0-9a-f]{16}$/);
    expect(keyIdentity(KEY)).toBe(expected);
    expect(keyIdentity(KEY)).toBe(keyIdentity(KEY));
    expect(keyIdentity(KEY)).not.toBe(keyIdentity(OTHER_KEY));
    expect(keyHint("sk-test-FAKE00001234")).toBe("…1234");
  });

  it("keeps a Claude key in a 0600 file under keys/", async () => {
    const root = await tempDir();
    await writeKeyFile(root, "acc-1", KEY);
    expect((await stat(join(root, "keys"))).mode & 0o777).toBe(0o700);
    expect((await stat(keyFile(root, "acc-1"))).mode & 0o777).toBe(0o600);
    expect(await readKeyFile(root, "acc-1")).toBe(KEY);
    await removeKeyFile(root, "acc-1");
    expect(await readKeyFile(root, "acc-1")).toBeNull();
    await expect(removeKeyFile(root, "acc-1")).resolves.toBeUndefined();
    expect(() => keyFile(root, "../x")).toThrow();
    expect(() => keyFile(root, "")).toThrow();
    expect(() => keyFile(root, "a/b")).toThrow();
    expect(() => keyFile(root, "a.b")).toThrow();
  });

  it("hands the Codex key over stdin, never argv", async () => {
    const dir = await tempDir();
    const home = await tempDir();
    const fakeCli = await writeFakeCli(
      dir,
      `const fs = require("node:fs");
const path = require("node:path");
fs.writeFileSync(path.join(__dirname, "argv.json"), JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(path.join(__dirname, "env.json"), JSON.stringify({ CODEX_HOME: process.env.CODEX_HOME }));
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { stdin += chunk; });
process.stdin.on("end", () => {
  fs.writeFileSync(path.join(__dirname, "stdin.txt"), stdin);
});
`,
    );

    await writeCodexKey([fakeCli], { ...process.env, CODEX_HOME: home }, KEY);
    expect(JSON.parse(await readFile(join(dir, "argv.json"), "utf8"))).toEqual(["login", "--with-api-key"]);
    expect(JSON.parse(await readFile(join(dir, "env.json"), "utf8"))).toEqual({ CODEX_HOME: home });
    expect(await readFile(join(dir, "stdin.txt"), "utf8")).toBe(KEY);

    await writeCodexKey([process.execPath, fakeCli], { CODEX_HOME: home }, OTHER_KEY);
    expect(JSON.parse(await readFile(join(dir, "argv.json"), "utf8"))).toEqual(["login", "--with-api-key"]);
    expect(await readFile(join(dir, "stdin.txt"), "utf8")).toBe(OTHER_KEY);
  });

  it("never includes the key or stderr in writeCodexKey errors", async () => {
    const dir = await tempDir();
    const home = await tempDir();

    const failingCli = await writeFakeCli(
      dir,
      `let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { stdin += chunk; });
process.stdin.on("end", () => {
  process.stderr.write("rejected key: " + stdin + "\\n");
  process.stdout.write("stdout key: " + stdin + "\\n");
  process.exit(1);
});
`,
    );
    const exitError = await writeCodexKey([failingCli], { ...process.env, CODEX_HOME: home }, KEY).catch(error => error);
    expect(exitError).toBeInstanceOf(Error);
    expect((exitError as Error).message).toBe("Codex could not save the key.");
    expect((exitError as Error).message).not.toContain(KEY);

    const spawnError = await writeCodexKey([join(dir, "does-not-exist")], { CODEX_HOME: home }, KEY).catch(error => error);
    expect(spawnError).toBeInstanceOf(Error);
    expect((spawnError as Error).message).toBe("Codex could not save the key.");
    expect((spawnError as Error).message).not.toContain(KEY);

    const hangingCli = await writeFakeCli(
      dir,
      `setInterval(() => {}, 1000);\n`,
    );
    const timeoutError = await writeCodexKey([hangingCli], { ...process.env, CODEX_HOME: home }, KEY, 100).catch(error => error);
    expect(timeoutError).toBeInstanceOf(Error);
    expect((timeoutError as Error).message).toBe("Codex could not save the key.");
    expect((timeoutError as Error).message).not.toContain(KEY);
  });

  it("reads only an API-key auth.json", async () => {
    const home = await tempDir();
    expect(await readCodexKey(home)).toBeNull();
    await writeFile(join(home, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: KEY }));
    expect(await readCodexKey(home)).toBe(KEY);
    await writeFile(join(home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: {} }));
    expect(await readCodexKey(home)).toBeNull();
    await writeFile(join(home, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "" }));
    expect(await readCodexKey(home)).toBeNull();
    await writeFile(join(home, "auth.json"), "not valid json");
    expect(await readCodexKey(home)).toBeNull();
  });
});
