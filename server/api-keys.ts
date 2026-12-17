import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ApiKeyProvider } from "../shared/contracts";
import { atomicWrite, isMissing } from "./files";

const ANTHROPIC_MODELS_URL = "https://api.anthropic.com/v1/models?limit=1000";
const ANTHROPIC_VERSION = "2023-06-01";
const OPENAI_MODELS_URL = "https://api.openai.com/v1/models";
const MAX_ANTHROPIC_PAGES = 5;
const ACCOUNT_ID = /^[A-Za-z0-9_-]+$/;
const CODEX_SAVE_ERROR = "Codex could not save the key.";

export type KeyCheck =
  | { status: "ready"; models: string[] }
  | { status: "rejected" }
  | { status: "unverified" };

export function keyIdentity(key: string): string {
  return `apikey:${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}

export function keyHint(key: string): string {
  return `…${key.slice(-4)}`;
}

function extractModelIds(body: unknown): string[] | null {
  if (!body || typeof body !== "object") return null;
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) return null;
  const models: string[] = [];
  for (const entry of data) {
    if (!entry || typeof entry !== "object") return null;
    const id = (entry as { id?: unknown }).id;
    if (typeof id !== "string" || id.length === 0) return null;
    models.push(id);
  }
  return models;
}

export async function checkApiKey(
  provider: ApiKeyProvider,
  key: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<KeyCheck> {
  try {
    const signal = (AbortSignal as typeof AbortSignal & { timeout(ms: number): AbortSignal }).timeout(timeoutMs);
    if (provider === "codex") {
      const response = await fetchImpl(OPENAI_MODELS_URL, {
        method: "GET",
        headers: { Authorization: `Bearer ${key}` },
        signal,
        redirect: "error",
      });
      if (response.status === 401 || response.status === 403) return { status: "rejected" };
      if (response.status !== 200) return { status: "unverified" };
      const models = extractModelIds(await response.json());
      return models ? { status: "ready", models } : { status: "unverified" };
    }

    const models: string[] = [];
    let afterId: string | null = null;
    const headers = { "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION };
    for (let page = 0; page < MAX_ANTHROPIC_PAGES; page++) {
      const url = afterId ? `${ANTHROPIC_MODELS_URL}&after_id=${encodeURIComponent(afterId)}` : ANTHROPIC_MODELS_URL;
      const response = await fetchImpl(url, { method: "GET", headers, signal, redirect: "error" });
      if (response.status === 401 || response.status === 403) return { status: "rejected" };
      if (response.status !== 200) return { status: "unverified" };
      const body = (await response.json()) as Record<string, unknown>;
      const pageModels = extractModelIds(body);
      if (!pageModels) return { status: "unverified" };
      models.push(...pageModels);
      if (body.has_more !== true) break;
      const nextId = body.last_id;
      if (typeof nextId !== "string" || nextId.length === 0) break;
      afterId = nextId;
    }
    return { status: "ready", models };
  } catch {
    return { status: "unverified" };
  }
}

export function keyFile(root: string, accountId: string): string {
  if (!ACCOUNT_ID.test(accountId)) throw new Error("Invalid account id.");
  return join(root, "keys", accountId);
}

export async function writeKeyFile(root: string, accountId: string, key: string): Promise<void> {
  await atomicWrite(keyFile(root, accountId), key, 0o600);
}

export async function readKeyFile(root: string, accountId: string): Promise<string | null> {
  try {
    const value = (await readFile(keyFile(root, accountId), "utf8")).trim();
    return value.length > 0 ? value : null;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export async function removeKeyFile(root: string, accountId: string): Promise<void> {
  await rm(keyFile(root, accountId), { force: true });
}

export async function writeCodexKey(
  command: string[],
  env: NodeJS.ProcessEnv,
  key: string,
  timeoutMs = 20_000,
): Promise<void> {
  const [executable, ...prefix] = command;
  if (!executable) throw new Error(CODEX_SAVE_ERROR);
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let forceKill: ReturnType<typeof setTimeout> | undefined;
    const fail = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(new Error(CODEX_SAVE_ERROR));
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve();
    };

    let child;
    try {
      child = spawn(executable, [...prefix, "login", "--with-api-key"], {
        env,
        stdio: ["pipe", "ignore", "ignore"],
        windowsHide: true,
      });
    } catch {
      fail();
      return;
    }

    timer = setTimeout(() => {
      if (settled) return;
      try { child.kill("SIGTERM"); } catch {}
      forceKill = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 500);
      forceKill.unref();
      fail();
    }, timeoutMs);
    timer.unref();

    child.once("exit", () => {
      if (forceKill) clearTimeout(forceKill);
    });
    child.once("error", fail);
    child.once("close", (code, signal) => {
      if (code === 0 && signal === null) succeed();
      else fail();
    });
    child.stdin.on("error", () => {});
    child.stdin.end(key);
  });
}

export async function readCodexKey(home: string): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(join(home, "auth.json"), "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    if (record.auth_mode !== "apikey") return null;
    if (typeof record.OPENAI_API_KEY !== "string" || record.OPENAI_API_KEY.trim().length === 0) return null;
    return record.OPENAI_API_KEY;
  } catch {
    return null;
  }
}
