# API Key Accounts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Official Anthropic and OpenAI API keys become a second kind of account that agents reach only when every usable subscription's limits ran out (opt-in per provider), and leave again as soon as a subscription has room.

**Architecture:** A key is a managed account with `kind: "apiKey"` and its own profile home, so bindings, switching, receipts, failover rows and `/account` work unchanged. New code sits where the plugin reads limits or identity: key validation and storage (`server/api-keys.ts`), the choice rules (`server/selection.ts`), the return-to-subscription loop (`server/key-return.ts`), and the Accounts UI.

**Tech Stack:** TypeScript, Node ≥ 22.12, Zod, `@getpaseo/plugin` 0.11.4 API, React Native client, Vitest, esbuild launcher bundle.

**Spec:** `docs/superpowers/specs/2026-12-07-api-key-accounts-design.md`

## Global Constraints

- Branch: `feat/api-key-accounts` from `origin/main` (0.11.7, which already carries the sign-in recovery of #71; #55 is an issue, not a PR). Do not build on `wip/sign-in-55`.
- Only Paseo plugin API that exists in `@getpaseo/plugin` 0.11.4 (the pinned dev SDK); `npm run typecheck` proves it.
- Official endpoints only: `https://api.anthropic.com/v1/models` (headers `x-api-key`, `anthropic-version: 2023-06-01`) and `https://api.openai.com/v1/models` (header `Authorization: Bearer <key>`). No base URL setting.
- Key input: trimmed, 20–512 characters, `^[A-Za-z0-9_-]+$`.
- Claude key file: `<root>/keys/<accountId>`, mode `0600`, directory `0700` (`atomicWrite` gives both). Codex key: `codex login --with-api-key` with the key on stdin into the key profile's `auth.json`; key profile `config.toml` has `forced_login_method = "api"`.
- A key never appears in argv, logs, receipts, `usage-cache.json`, RPC outputs, error messages, or test fixtures other than obviously fake values such as `sk-test-FAKE…`.
- `identityKey` of a key: `"apikey:" + sha256(key).hex.slice(0, 16)`; `keyHint`: `"…" + key.slice(-4)`; `plan`: `"API key"`; `email`: `null`.
- Registry defaults for old files: `kind: "subscription"`, `models: null`, `keyFallback: { claude: false, codex: false }`, `returnTo: null`.
- Fixed copy (exact strings):
  - `"The key was rejected."` · `"Could not verify the key; try again."` · `"An API key cannot be the default."`
  - `"An API key has no sign-in. Use Replace key instead."` · `"Only an API key can be replaced."`
  - `"This key is already added as <label>."` · launcher: `"The API key is unavailable; replace the key in Accounts."`
  - UI tag `"API key · paid per token"`; setting label `"Continue on an API key"` under `"When every subscription is used up"`, hint `"New agents and chats move to a key only when no subscription has room, and come back when a limit resets. Keys bill per token."`
  - Notes: `"Starting on the API key <to>: every subscription is used up."` · `"Back on <to>: its limit reset."`
  - Failover target suffix `" (API key, paid per token)"`; auto row adds `" It moves back when <from>'s limit resets."`
- Commit messages follow `git log` (imperative, sentence case) and end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No push, no PR without the owner's request.
- Every task ends green on `npm run typecheck && npm test`. Tasks that touch `server/launcher-main.ts` also run `npm run build` first (it regenerates `server/launcher-artifact.ts`, which is committed).

## Review Focus

1. **A key pasted with spaces or a trailing newline** (copied from a console) is stored trimmed and works; a value with other characters is refused before any network call. → Task 1 test `trims a pasted key and refuses foreign characters`.
2. **Adding fails half-way** (Codex CLI exits non-zero, disk full): no account stays in the list and no key file remains. → Task 4 test `leaves nothing behind when storing the key fails`.
3. **No network while a new agent is created with keys open:** the key's check is `unverified`, so the agent must not start on the key; it falls back to the blocked default as today. → Task 7 test `does not start on a key whose check fails`.
4. **Both return triggers at once** (a monitor reading and a turn end for the same agent): exactly one switch. → Task 9 test `runs one return per agent at a time`.
5. **`returnTo` points to a removed account, or to a plan that lost the agent's model:** the agent goes back to another subscription with room, or stays on the key. → Task 6 test `returns to another subscription when the one it left is gone or lacks the model`.

---

### Task 0: Branch

- [x] **Step 1–2:** Paseo worktree `feat/api-key-accounts` branched off `origin/main` (530c6d5, 0.11.7); spec and plan copied in.
- [ ] **Step 3:** Commit both documents: `git add docs/superpowers/specs/2026-12-07-api-key-accounts-design.md docs/superpowers/plans/2026-12-08-api-key-accounts.md && git commit -m "Add the API key accounts design and plan"`.

### Task 1: Contracts and registry fields

**Files:**
- Modify: `shared/contracts.ts`, `server/store.ts`
- Test: `tests/store.test.ts`, `tests/contracts-keys.test.ts` (create)

**Interfaces:**
- Produces:
  - `AccountKindSchema = z.enum(["subscription", "apiKey"])`, `type AccountKind`
  - `AccountSchema` + `kind: AccountKindSchema.default("subscription")`, `keyHint: z.string().nullable().optional()`
  - `StateSchema` + `keyFallback: z.object({claude: z.boolean(), codex: z.boolean()}).default({claude: false, codex: false})`
  - `ApiKeySchema = z.string().trim().min(20).max(512).regex(/^[A-Za-z0-9_-]+$/, "An API key has only letters, digits, - and _.")`
  - RPCs `addApiKey` (`accounts.add-key`, input `{provider, label: trim 1..80, key: ApiKeySchema}`, output `AccountSchema`), `replaceApiKey` (`accounts.replace-key`, input `{accountId, key: ApiKeySchema}`, output `AccountSchema`), `setKeyFallback` (`accounts.key-fallback`, input `{provider, enabled: boolean}`, output `{}`)
  - `StoredAccountSchema` + `models: z.array(z.string()).nullable().default(null)`
  - `StoredBindingSchema` + `returnTo: z.string().nullable().default(null)`
  - `RegistrySchema` + `keyFallback` (default `{claude: false, codex: false}`)
  - `AccountStore.add(provider: Provider, label: string, kind: AccountKind = "subscription"): Promise<StoredAccount>`
  - `AccountStore.snapshot()` returns `keyFallback`

- [ ] **Step 1: Write the failing tests**

```ts
// tests/store.test.ts
it("reads a registry from before API keys with subscription defaults", async () => {
  // write a registry fixture without kind/models/keyFallback/returnTo, then:
  const registry = await readRegistry(root);
  expect(registry.accounts.every(a => a.kind === "subscription" && a.models === null)).toBe(true);
  expect(registry.keyFallback).toEqual({ claude: false, codex: false });
  expect(registry.bindings.every(b => b.returnTo === null)).toBe(true);
  expect((await store.snapshot()).keyFallback).toEqual({ claude: false, codex: false });
});
it("adds an API key account as a managed account of kind apiKey", async () => {
  const account = await store.add("claude", "Backup", "apiKey");
  expect(account).toMatchObject({ kind: "apiKey", source: "managed", authStatus: "needs_auth" });
  expect(AccountSchema.parse(account)).not.toHaveProperty("models");
  expect(AccountSchema.parse(account)).not.toHaveProperty("home");
});
// tests/contracts-keys.test.ts
it("trims a pasted key and refuses foreign characters", () => {
  expect(addApiKey.input.parse({ provider: "claude", label: "B", key: "  sk-test-FAKE0000000000000\n" }).key).toBe("sk-test-FAKE0000000000000");
  expect(() => addApiKey.input.parse({ provider: "claude", label: "B", key: "sk-test FAKE 0000000000000" })).toThrow();
  expect(() => addApiKey.input.parse({ provider: "claude", label: "B", key: "short" })).toThrow();
});
```

- [ ] **Step 2:** `npx vitest run --config tests/vitest.config.ts tests/store.test.ts tests/contracts-keys.test.ts` → FAIL (`kind` undefined / `addApiKey` not exported).
- [ ] **Step 3:** Add the schemas, RPCs and store changes above. Every place that pushes a binding literal (`AccountStore.prepare`, `SwitchService.bindNewAgent`, `bindRequested`) adds `returnTo: null`; let `tsc` find them.
- [ ] **Step 4:** Run the two test files → PASS; then `npm run typecheck && npm test` → PASS.
- [ ] **Step 5:** Commit: `Add account kinds, key fallback and return fields to the registry`.

### Task 2: Key validation and storage

**Files:**
- Create: `server/api-keys.ts`
- Test: `tests/api-keys.test.ts`

**Interfaces:**
- Produces:
  - `type KeyCheck = { status: "ready"; models: string[] } | { status: "rejected" } | { status: "unverified" }`
  - `keyIdentity(key: string): string`, `keyHint(key: string): string`
  - `checkApiKey(provider: Provider, key: string, fetchImpl: typeof fetch = fetch, timeoutMs = 10_000): Promise<KeyCheck>`. Anthropic: `GET …/v1/models?limit=1000`, follow `has_more` with `after_id=<last_id>`, at most 5 pages, models from `data[].id`. OpenAI: `GET …/v1/models`, models from `data[].id`. 200 → `ready`; 401 or 403 → `rejected`; any other status, timeout or network error → `unverified`. Uses `AbortSignal.timeout(timeoutMs)`.
  - `keyFile(root: string, accountId: string): string` → `join(root, "keys", accountId)`; refuses an `accountId` outside `^[A-Za-z0-9_-]+$`.
  - `writeKeyFile(root, accountId, key): Promise<void>` (via `atomicWrite`), `readKeyFile(root, accountId): Promise<string | null>` (null when missing), `removeKeyFile(root, accountId): Promise<void>` (force).
  - `writeCodexKey(command: string[], env: NodeJS.ProcessEnv, key: string): Promise<void>`: spawns `[...command, "login", "--with-api-key"]`, writes `key` to stdin and closes it, 20 s timeout; non-zero exit → `Error("Codex could not save the key.")` (no stderr in the message).
  - `readCodexKey(home: string): Promise<string | null>`: `auth.json` with `auth_mode === "apikey"` and a string `OPENAI_API_KEY`, else null.

- [ ] **Step 1: Write the failing tests** with a fake `fetch` and a fake Codex CLI script in a temp dir:

```ts
it("accepts a key the provider lists models for, across pages", async () => {
  const fetch = fakeFetch([{ status: 200, body: { data: [{ id: "claude-a" }], has_more: true, last_id: "claude-a" } },
                           { status: 200, body: { data: [{ id: "claude-b" }], has_more: false, last_id: "claude-b" } }]);
  expect(await checkApiKey("claude", KEY, fetch)).toEqual({ status: "ready", models: ["claude-a", "claude-b"] });
  expect(fetch.calls[0].headers["x-api-key"]).toBe(KEY);
  expect(fetch.calls[1].url).toContain("after_id=claude-a");
});
it("tells a rejected key from one it could not check", async () => {
  expect(await checkApiKey("codex", KEY, fakeFetch([{ status: 401 }]))).toEqual({ status: "rejected" });
  expect(await checkApiKey("codex", KEY, fakeFetch([{ status: 403 }]))).toEqual({ status: "rejected" });
  expect(await checkApiKey("codex", KEY, fakeFetch([{ status: 500 }]))).toEqual({ status: "unverified" });
  expect(await checkApiKey("codex", KEY, failingFetch())).toEqual({ status: "unverified" });
});
it("derives a stable identity and a four-character hint", () => {
  expect(keyIdentity(KEY)).toMatch(/^apikey:[0-9a-f]{16}$/);
  expect(keyIdentity(KEY)).toBe(keyIdentity(KEY));
  expect(keyHint("sk-test-FAKE00001234")).toBe("…1234");
});
it("keeps a Claude key in a 0600 file under keys/", async () => {
  await writeKeyFile(root, "acc-1", KEY);
  expect((await stat(keyFile(root, "acc-1"))).mode & 0o777).toBe(0o600);
  expect(await readKeyFile(root, "acc-1")).toBe(KEY);
  await removeKeyFile(root, "acc-1");
  expect(await readKeyFile(root, "acc-1")).toBeNull();
  expect(() => keyFile(root, "../x")).toThrow();
});
it("hands the Codex key over stdin, never argv", async () => {
  // fake CLI script records argv to argv.json and stdin to stdin.txt
  await writeCodexKey([fakeCli], { CODEX_HOME: home }, KEY);
  expect(JSON.parse(await readFile(join(dir, "argv.json"), "utf8"))).toEqual(["login", "--with-api-key"]);
  expect(await readFile(join(dir, "stdin.txt"), "utf8")).toBe(KEY);
});
it("reads only an API-key auth.json", async () => {
  await writeFile(join(home, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: KEY }));
  expect(await readCodexKey(home)).toBe(KEY);
  await writeFile(join(home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: {} }));
  expect(await readCodexKey(home)).toBeNull();
});
```

- [ ] **Step 2:** Run `tests/api-keys.test.ts` → FAIL (module missing).
- [ ] **Step 3:** Implement `server/api-keys.ts` with the signatures above.
- [ ] **Step 4:** Run the file → PASS; `npm run typecheck && npm test` → PASS.
- [ ] **Step 5:** Commit: `Validate and store API keys`.

### Task 3: Codex key profile configuration

**Files:**
- Modify: `server/profiles.ts` (`prepareProfile`)
- Test: `tests/profiles.test.ts`

**Interfaces:**
- Produces: `prepareProfile({ provider, home, sourceHome, sourceEnvironment?, kind? }: { …; kind?: AccountKind })`; default `"subscription"`. For `provider === "codex" && kind === "apiKey"` the written `config.toml` has `forced_login_method = "api"`; everything else as today.

- [ ] **Step 1: Write the failing test**

```ts
it("lets a Codex key profile log in with its key even when the source forces ChatGPT", async () => {
  await writeFile(join(source, "config.toml"), 'forced_login_method = "chatgpt"\nmodel = "gpt-x"\n');
  await prepareProfile({ provider: "codex", home: keyHome, sourceHome: source, kind: "apiKey" });
  const config = TOML.parse(await readFile(join(keyHome, "config.toml"), "utf8"));
  expect(config).toMatchObject({ forced_login_method: "api", model: "gpt-x", cli_auth_credentials_store: "file" });
  await prepareProfile({ provider: "codex", home: subHome, sourceHome: source });
  expect(TOML.parse(await readFile(join(subHome, "config.toml"), "utf8")).forced_login_method).toBe("chatgpt");
});
```

- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS; full suite → PASS.
- [ ] **Step 5:** Commit: `Prepare Codex key profiles for API-key login`.

### Task 4: Controller key lifecycle and RPC handlers

**Files:**
- Modify: `server/controller.ts`, `index.server.ts` (handlers only), `server/paseo-usage.ts` (`discoverAccounts`)
- Test: `tests/controller-keys.test.ts` (create), `tests/paseo-usage.test.ts`, `tests/session-env.test.ts`

**Interfaces:**
- Consumes: Task 1 schemas, Task 2 functions, Task 3 `kind`.
- Produces:
  - `new AccountController(root, loginDependencies = {}, keyDependencies: Partial<{ check: typeof checkApiKey; writeCodexKey: typeof writeCodexKey }> = {})`
  - `addKey(provider: Provider, label: string, key: string): Promise<Account>`
  - `replaceKey(id: string, key: string): Promise<Account>`
  - `setKeyFallback(provider: Provider, enabled: boolean): Promise<void>`
  - `checkAccount(id)` for `kind === "apiKey"`: reads the stored key (Claude `readKeyFile`, Codex `readCodexKey(home)`); none → `needs_auth`; `checkApiKey` `ready` → `authStatus: "ready"`, `models` replaced; `rejected` → `needs_auth`; `unverified` → `error`, `models` kept. Never runs `probeAccount` or token renewal for keys.
  - Handlers: `addApiKey` → `ensureRuntime` + `addKey`; `replaceApiKey` → `replaceKey`; `setKeyFallback` → `setKeyFallback`.

`addKey` order: refuse an unavailable provider CLI → `checkApiKey` (rejected/unverified → `Error` with the fixed copy) → refuse a duplicate `identityKey` among the provider's accounts (`"This key is already added as <label>."`) → `store.add(provider, label, "apiKey")` → `prepareProfile({…, kind: "apiKey"})` → store the key (Claude `writeKeyFile`; Codex `writeCodexKey(accountCommand(state, "codex"), buildAccountEnv("codex", home, process.env), key)`) → one `store.change` sets `identityKey`, `lastIdentityKey`, `keyHint`, `models`, `plan: "API key"`, `email: null`, `authStatus: "ready"`. Any failure after `store.add` removes the account, its profile directory and key file before rethrowing.

`replaceKey`: refuses a non-key account (`"Only an API key can be replaced."`), validates like `addKey`, refuses a key stored for another account, stores it, then sets `identityKey`, `lastIdentityKey`, `keyHint`, `models`, `authStatus: "ready"` and increments `generation`. Bindings untouched.

Other changes: `setDefault` refuses keys (`"An API key cannot be the default."`); `startLogin` and `login` refuse keys (`"An API key has no sign-in. Use Replace key instead."`); `remove` calls `removeKeyFile` for a Claude key and skips `removeAccountCredentials` for keys; `readQuotaAccounts` leaves keys out; `finishLogin` does not call `usage.refresh` for keys; `discoverAccounts` skips `kind === "apiKey"`.

- [ ] **Step 1: Write the failing tests** (controller in a temp root as in `tests/controller.test.ts`; `check` and `writeCodexKey` injected):

```ts
it("adds a Claude key after the provider accepts it, and never returns the key", async () => {
  const account = await controller.addKey("claude", "Backup", KEY);
  expect(account).toMatchObject({ kind: "apiKey", plan: "API key", keyHint: "…" + KEY.slice(-4), authStatus: "ready" });
  expect(JSON.stringify(account)).not.toContain(KEY);
  expect(await readKeyFile(root, account.id)).toBe(KEY);
  expect(JSON.stringify(await controller.store.snapshot())).not.toContain(KEY);
});
it("refuses a rejected or unverifiable key before creating anything", async () => {
  check.mockResolvedValueOnce({ status: "rejected" });
  await expect(controller.addKey("claude", "B", KEY)).rejects.toThrow("The key was rejected.");
  check.mockResolvedValueOnce({ status: "unverified" });
  await expect(controller.addKey("claude", "B", KEY)).rejects.toThrow("Could not verify the key; try again.");
  expect((await controller.store.read()).accounts.filter(a => a.kind === "apiKey")).toHaveLength(0);
});
it("refuses the same key twice", async () => {
  await controller.addKey("codex", "First", KEY);
  await expect(controller.addKey("codex", "Second", KEY)).rejects.toThrow("This key is already added as First.");
});
it("leaves nothing behind when storing the key fails", async () => {
  writeCodexKey.mockRejectedValueOnce(new Error("Codex could not save the key."));
  await expect(controller.addKey("codex", "B", KEY)).rejects.toThrow();
  const state = await controller.store.read();
  expect(state.accounts.some(a => a.kind === "apiKey")).toBe(false);
  expect(await readdir(join(root, "accounts")).catch(() => [])).toEqual([]);
});
it("replaces a key in place: new identity, next generation, same bindings", async () => {
  const key = await controller.addKey("claude", "Backup", KEY);
  await bind("agent-1", key.id);
  const before = accountFrom(await controller.store.read(), key.id);
  await controller.replaceKey(key.id, KEY2);
  const after = accountFrom(await controller.store.read(), key.id);
  expect(after.identityKey).toBe(keyIdentity(KEY2));
  expect(after.generation).toBe(before.generation + 1);
  expect(after.keyHint).toBe("…" + KEY2.slice(-4));
  expect(await readKeyFile(root, key.id)).toBe(KEY2);
  expect((await controller.store.read()).bindings.find(b => b.agentId === "agent-1")?.currentAccountId).toBe(key.id);
  await expect(controller.replaceKey("system-claude", KEY2)).rejects.toThrow("Only an API key can be replaced.");
});
it("checks a key against the provider and keeps its models on a failed check", async () => {
  const key = await controller.addKey("claude", "Backup", KEY);       // check → ready, ["m-1"]
  check.mockResolvedValueOnce({ status: "ready", models: ["m-2"] });
  expect(await controller.checkAccount(key.id)).toMatchObject({ authStatus: "ready", models: ["m-2"] });
  check.mockResolvedValueOnce({ status: "unverified" });
  expect(await controller.checkAccount(key.id)).toMatchObject({ authStatus: "error", models: ["m-2"] });
  check.mockResolvedValueOnce({ status: "rejected" });
  expect(await controller.checkAccount(key.id)).toMatchObject({ authStatus: "needs_auth" });
  await removeKeyFile(root, key.id);
  expect(await controller.checkAccount(key.id)).toMatchObject({ authStatus: "needs_auth" });
});
it("keeps keys out of defaults, sign-in, limits and Paseo's usage list", async () => {
  await expect(controller.setDefault("claude", key.id)).rejects.toThrow("An API key cannot be the default.");
  await expect(controller.startLogin(paseo, key.id)).rejects.toThrow("An API key has no sign-in. Use Replace key instead.");
  expect((await controller.quotaAccounts()).some(a => a.id === key.id)).toBe(false);
  expect(discoverAccounts(await controller.store.read(), { kind: "global" }).some(a => a.input.accountId === key.id)).toBe(false);
});
it("deletes the key file with the account", async () => {
  const key = await controller.addKey("claude", "Backup", KEY);
  await controller.remove(key.id);
  expect(await readKeyFile(root, key.id)).toBeNull();
});
```

In `tests/session-env.test.ts` add: `profileEnv` gives a Claude key agent `CLAUDE_CONFIG_DIR = <key home>` (no code change expected; the test pins it).

- [ ] **Step 2:** Run the new and touched test files → FAIL.
- [ ] **Step 3:** Implement the controller methods, the guards, the `discoverAccounts` filter and the three handlers.
- [ ] **Step 4:** Run → PASS; `npm run typecheck && npm test` → PASS.
- [ ] **Step 5:** Commit: `Add, replace, check and remove API key accounts`.

### Task 5: Launcher starts Claude with its key

**Files:**
- Modify: `server/launcher-main.ts`; regenerate `server/launcher-artifact.ts` with `npm run build`
- Test: `tests/runtime.test.ts` (the `standalone native-provider launcher` block)

**Interfaces:**
- Consumes: `readKeyFile` (Task 2), `prepareProfile({…, kind})` (Task 3), `StoredAccount.kind` (Task 1).
- Behaviour: for a managed account, pass `kind: account.kind` to `prepareProfile`. After `env = buildAccountEnv(...)`, when `provider === "claude" && account.kind === "apiKey"`, set `env.ANTHROPIC_API_KEY` from `readKeyFile(root, account.id)`; null or a read error → `LauncherError("The API key is unavailable; replace the key in Accounts.")`. `--account-switcher-login` for a key account → `LauncherError("Only managed account profiles support this login command.")` (existing copy). Codex keys need nothing extra.

- [ ] **Step 1: Write the failing tests**, following the existing launcher tests (fake CLI script that writes its env to a file):

```ts
it("starts a Claude key agent with its key and nothing else from the host's auth env", async () => {
  // registry: Claude key account bound to agent-1; key file written; host env has ANTHROPIC_BASE_URL unset
  const result = await run(launcherPath(root, "claude"), [], { PASEO_AGENT_ID: "agent-1" });
  expect(result.code).toBe(0);
  expect(recordedEnv.ANTHROPIC_API_KEY).toBe(KEY);
  expect(recordedEnv.CLAUDE_CONFIG_DIR).toBe(keyAccount.home);
});
it("refuses to start a Claude key agent whose key file is gone", async () => {
  await removeKeyFile(root, keyAccount.id);
  const result = await run(launcherPath(root, "claude"), [], { PASEO_AGENT_ID: "agent-1" });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("The API key is unavailable; replace the key in Accounts.");
  expect(result.stderr).not.toContain(root);
});
it("replaces any key or base URL from the host's environment with the stored key", async () => {
  // The daemon-level refusal lives in integration (assertSubscriptionEnvironment in server/integration.ts) and is unchanged;
  // the launcher's own guarantee is that buildAccountEnv strips host auth variables before the stored key is set.
  const result = await run(launcherPath(root, "claude"), [], { PASEO_AGENT_ID: "agent-1", ANTHROPIC_API_KEY: "sk-test-FAKEHOST000000000", ANTHROPIC_BASE_URL: "https://example.invalid" });
  expect(result.code).toBe(0);
  expect(recordedEnv.ANTHROPIC_API_KEY).toBe(KEY);
  expect(recordedEnv.ANTHROPIC_BASE_URL).toBeUndefined();
});
```

- [ ] **Step 2:** `npm run build && npx vitest run --config tests/vitest.config.ts tests/runtime.test.ts` → FAIL.
- [ ] **Step 3:** Implement in `server/launcher-main.ts`.
- [ ] **Step 4:** `npm run build && npm run typecheck && npm test` → PASS.
- [ ] **Step 5:** Commit `server/launcher-main.ts`, `server/launcher-artifact.ts`, the test: `Start Claude key agents with their key`.

### Task 6: Choice rules for keys

**Files:**
- Modify: `server/selection.ts`, `server/failover.ts` (`failoverDecision` only)
- Test: `tests/selection.test.ts`, `tests/failover.test.ts`

**Interfaces:**
- Produces:
  - `SelectionAccount` + `kind?: AccountKind; models?: readonly string[] | null`
  - `launchOrder(input)` and `defaultBlocker(input)` accept `keys?: boolean` (default `false`)
  - `keysOpen(input: Parameters<typeof launchOrder>[0]): boolean`
  - `returnTarget(input: { returnTo: string | null; defaultId: string | null; accounts: readonly SelectionAccount[]; usage: readonly UsageSnapshot[]; model: string | null; now: number }): string | null`
  - `failoverDecision(input)` accepts `keys?: boolean` and passes it to `launchOrder`.

Rules (the algorithm the signatures do not fix):

```ts
// Subscriptions: today's logic, unchanged, over accounts with kind !== "apiKey".
// Their model check keeps today's `known` (subscription snapshots only).
keysOpen = !subs.some(usable) && subs.some(a => blocker(snapshotOf(a.id), subModel, now) === "exhausted")
  where usable(a) = a.authStatus === "ready" && !a.loginToken && blocker(snapshotOf(a.id), subModel, now) === null
// Keys, only when input.keys && keysOpen:
keyIds = accounts with kind "apiKey", authStatus "ready", no loginToken, and fits(model), in registry order
  where fits = !model || !knownToAny || !a.models || a.models.includes(model)
        knownToAny = some key's models or some subscription snapshot's models include model
order = blocker(default) ? [...keyIds, defaultId] : [defaultId, ...keyIds]   // spares are empty when keys are open
// returnTarget:
anchor = returnTo if it is a subscription in accounts, else defaultId if it is, else the first subscription; none → null
candidates = launchOrder({ defaultId: anchor, accounts: subs, usage, model, now })   // keys excluded
return first candidate that is usable and whose snapshot status is "ok" or "stale", else null
```

- [ ] **Step 1: Write the failing tests**

```ts
describe("API keys in the order", () => {
  const key = (id: string, models: string[] | null = null) => ({ id, authStatus: "ready", loginToken: null, kind: "apiKey" as const, models });
  it("leaves keys out while the opt-in is off or a subscription can take the agent", () => {
    expect(launchOrder({ defaultId: "a", accounts: [ready("a"), key("k")], usage: [snapshot("a", [window(100)])], model: null, now })).toEqual(["a"]);
    expect(launchOrder({ defaultId: "a", accounts: [ready("a"), ready("b"), key("k")], usage: [snapshot("a", [window(100)])], model: null, now, keys: true })).toEqual(["b", "a"]);
  });
  it("puts keys before a used-up default once every usable subscription ran out", () => {
    expect(launchOrder({ defaultId: "a", accounts: [ready("a"), ready("b"), key("k1"), key("k2")],
      usage: [snapshot("a", [window(100)]), snapshot("b", [window(100)])], model: null, now, keys: true })).toEqual(["k1", "k2", "a"]);
  });
  it("does not open keys for a subscription that is only signed out, signing in or unverified", () => {
    const out = { id: "b", authStatus: "needs_auth", loginToken: null };
    expect(keysOpen({ defaultId: "a", accounts: [ready("a"), key("k")], usage: [], model: null, now, keys: true })).toBe(false);
    expect(keysOpen({ defaultId: "b", accounts: [out, key("k")], usage: [], model: null, now, keys: true })).toBe(false);
    expect(keysOpen({ defaultId: "a", accounts: [ready("a"), out, key("k")], usage: [snapshot("a", [window(100)])], model: null, now, keys: true })).toBe(true);
  });
  it("skips a key that does not list the agent's model, when some account lists it", () => {
    expect(launchOrder({ defaultId: "a", accounts: [ready("a"), key("k1", ["m-1"]), key("k2", ["m-2"])],
      usage: [snapshot("a", [window(100)])], model: "m-2", now, keys: true })).toEqual(["k2", "a"]);
    expect(launchOrder({ defaultId: "a", accounts: [ready("a"), key("k1", ["m-1"])],
      usage: [snapshot("a", [window(100)])], model: "alias", now, keys: true })).toEqual(["k1", "a"]);
  });
});
describe("going back from a key", () => {
  const base = { defaultId: "a", accounts: [ready("a"), ready("b"), key("k")], model: null, now };
  it("returns to the subscription it left once a reading shows room", () => {
    expect(returnTarget({ ...base, returnTo: "a", usage: [snapshot("a", [window(10)])] })).toBe("a");
  });
  it("stays on the key without a reading, or while the target is still used up", () => {
    expect(returnTarget({ ...base, returnTo: "a", usage: [] })).toBeNull();
    expect(returnTarget({ ...base, returnTo: "a", usage: [snapshot("a", [window(100)]), snapshot("b", [window(100)])] })).toBeNull();
  });
  it("returns to another subscription when the one it left is gone or lacks the model", () => {
    expect(returnTarget({ ...base, defaultId: "b", returnTo: "gone", usage: [snapshot("b", [window(10)])] })).toBe("b");
    expect(returnTarget({ ...base, returnTo: "a", model: "m-2",
      usage: [snapshot("a", [window(10)], { models: ["m-1"] }), snapshot("b", [window(10)], { models: ["m-2"] })] })).toBe("b");
  });
});
// tests/failover.test.ts
it("offers a key when no subscription has room and keys are on", () => {
  const accounts = [ready("a"), ready("b"), key("k")], usage = [snapshot("a", [window(100)]), snapshot("b", [window(100)])];
  expect(failoverDecision({ currentId: "a", accounts, usage, model: null, now, keys: true })).toMatchObject({ kind: "offer", toId: "k" });
  expect(failoverDecision({ currentId: "a", accounts, usage, model: null, now })).toMatchObject({ kind: "none" });
});
it("offers nothing from a key: it has no readings", () => {
  expect(failoverDecision({ currentId: "k", accounts: [ready("a"), key("k")], usage: [], model: null, now, keys: true })).toBeNull();
});
```

- [ ] **Step 2:** Run both files → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS; full suite → PASS.
- [ ] **Step 5:** Commit: `Let keys follow used-up subscriptions and lead back to them`.

### Task 7: Switch service bookkeeping

**Files:**
- Modify: `server/switching.ts`, `shared/timeline.ts`
- Test: `tests/switching.test.ts`, `tests/timeline-note.test.ts`

**Interfaces:**
- Consumes: `launchOrder(..., keys)` (Task 6), `StoredBinding.returnTo` (Task 1).
- Produces:
  - `SwitchService.apply(agentId, expected?, switching?, returnTo: string | null = null)`: the confirming `store.change` sets `b.returnTo = returnTo`. A user's Apply and `/account` therefore clear it.
  - `SwitchService.switchTo(agentId, accountId)`: when the target is a key, passes `returnTo` = the binding's `currentAccountId` if that is a subscription, else the binding's existing `returnTo`; otherwise passes `null`.
  - `bindNewAgent` calls `launchOrder({...evidence, keys: state.keyFallback[provider]})` (still only when `fallback` is on); a chosen key gets `returnTo: selected` and `reason: "key"`. Reason union and `AccountNoteSchema.reason` gain `"key"`; `AccountNoteSchema.kind` gains `"returned"`.
  - `noteText`: `started` + `key` → `"Starting on the API key <to>: every subscription is used up."`; `returned` → `"Back on <to>: its limit reset."`

- [ ] **Step 1: Write the failing tests**

```ts
it("starts a new agent on a key when every subscription ran out, and remembers the default to return to", async () => {
  // registry: default "a" exhausted, key "k" ready, keyFallback.claude true
  const bound = await service.bindNewAgent("agent-1", "claude");
  expect(bound).toMatchObject({ accountId: "k", reason: "key" });
  expect(binding("agent-1")).toMatchObject({ launchAccountId: "k", returnTo: "a" });
});
it("does not start on a key whose check fails", async () => {
  checkAccount.mockImplementation(async id => ({ authStatus: id === "k" ? "error" : "ready" }));
  expect((await service.bindNewAgent("agent-1", "claude"))?.accountId).toBe("a");
});
it("records where a failover to a key came from, and clears it on any user switch", async () => {
  await service.switchTo("agent-1", "k");
  expect(binding("agent-1").returnTo).toBe("a");
  await service.prepare("agent-1", "b"); await service.apply("agent-1", "b");
  expect(binding("agent-1").returnTo).toBeNull();
});
it("keeps an agent named onto a key at creation off the return list", async () => {
  expect(await service.bindNewAgent("agent-2", "claude", null, "Backup")).toMatchObject({ accountId: "k", reason: "requested" });
  expect(binding("agent-2").returnTo).toBeNull();
});
// tests/timeline-note.test.ts
expect(noteText({ kind: "started", from: "Work", to: "Backup", reason: "key" })).toBe("Starting on the API key Backup: every subscription is used up.");
expect(noteText({ kind: "returned", from: "Backup", to: "Work", reason: null })).toBe("Back on Work: its limit reset.");
```

- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS; full suite → PASS.
- [ ] **Step 5:** Commit: `Track where an agent on a key came from`.

### Task 8: Failover row and guard for keys

**Files:**
- Modify: `shared/failover.ts`, `server/failover.ts` (`AutoFailoverGuard`)
- Test: `tests/failover.test.ts`, `tests/failover-row.test.ts`

**Interfaces:**
- Produces:
  - `FailoverRowSchema` + `toPaid: z.boolean().optional()` (no version change, like `fromId`).
  - `failoverText` / `failoverAction` name the target as `` `${to} (API key, paid per token)` `` when `toPaid`; the `auto` state with `toPaid` appends `` ` It moves back when ${from}'s limit resets.` `` before the `resumes === false` sentence.
  - `AutoFailoverGuard.allow(agentId, turnKey, fromId, toId, now, exempt = false)` and `record(…, exempt = false)`: exempt entries count for `hasTurn` and the one-per-turn rule only, never for the three-per-hour cap or the "left within the hour" list.

- [ ] **Step 1: Write the failing tests**

```ts
it("names a key as paid in the offer and the outcome", () => {
  const row = { rowId: "r", state: "offered", from: "Work", fromId: "a", to: "Backup", toId: "k", toPaid: true, resetsAt: null, error: null } as const;
  expect(failoverAction(row)?.label).toBe("Switch to Backup (API key, paid per token) and continue");
  expect(failoverText({ ...row, state: "auto" }, t => t)).toBe("Switched automatically from Work to Backup (API key, paid per token). It moves back when Work's limit resets.");
});
it("never blocks or counts moves onto a key", () => {
  const guard = new AutoFailoverGuard();
  for (const turn of ["t1", "t2", "t3"]) guard.record("ag", turn, turn === "t2" ? "b" : "a", turn === "t2" ? "a" : "b", now);
  expect(guard.allow("ag", "t4", "a", "b", now)).toBe(false);            // cap reached, unchanged
  expect(guard.allow("ag", "t4", "a", "k", now, true)).toBe(true);       // a key is exempt
  guard.record("ag", "t4", "a", "k", now, true);
  expect(guard.allow("ag", "t4", "a", "k", now, true)).toBe(false);      // still one per turn
});
```

- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS; full suite → PASS.
- [ ] **Step 5:** Commit: `Mark keys as paid in failover rows and exempt them from the guard`.

### Task 9: Return loop

**Files:**
- Create: `server/key-return.ts`
- Modify: `server/usage/index.ts` (`UsageOptions.onReading`), `server/controller.ts` (`onReading`)
- Test: `tests/key-return.test.ts` (create), `tests/usage.test.ts`

**Interfaces:**
- Consumes: `returnTarget` (Task 6), `switchTo` (Task 7), `AccountNote` `returned` (Task 7).
- Produces:
  - `UsageOptions.onReading?: (snapshot: UsageSnapshot) => void`, called after each successful (`status: "ok"`) reading is stored; a throwing listener is logged and ignored.
  - `AccountController.onReading(listener: (snapshot: UsageSnapshot) => void): () => void`.
  - `server/key-return.ts`:

```ts
export interface KeyReturnDependencies {
  read(): Promise<Registry>;
  usage(): Promise<UsageSnapshot[]>;
  model(paseo: PaseoApi, agentId: string): Promise<string | null>;
  switchTo(paseo: PaseoApi, agentId: string, accountId: string): Promise<void>;
  note(paseo: PaseoApi, agentId: string, note: AccountNote): Promise<void>;
  now?(): number;
}
export class KeyReturn {
  constructor(deps: KeyReturnDependencies);
  /** Moves agents that reached a key without the user's choice back to a subscription with room. `agentId` limits it to one agent. */
  check(paseo: PaseoApi, agentId?: string): Promise<void>;
}
```

`check`: candidates are bindings with `returnTo !== null`, `status === "ready"`, whose `currentAccountId` is a key, with integration enabled for the provider. Each candidate is claimed in an in-memory set **before** its first await and released in `finally`. Target from `returnTarget({ returnTo, defaultId: registry.defaults[provider], accounts: provider's accounts, usage, model, now })`; null → skip. `switchTo` resolved → `note(…, { kind: "returned", from: keyLabel, to: targetLabel, reason: null })`; `SwitchRefusal` → `console.log` one line; other errors → `console.error` without paths beyond the agent ID.

- [ ] **Step 1: Write the failing tests**

```ts
it("moves an agent from a key back to the subscription it left once a reading shows room", async () => {
  await keyReturn.check(paseo);
  expect(switchTo).toHaveBeenCalledWith(paseo, "agent-1", "a");
  expect(note).toHaveBeenCalledWith(paseo, "agent-1", { kind: "returned", from: "Backup", to: "Work", reason: null });
});
it("leaves alone agents on a key the user chose, on a subscription, or switching", async () => {
  registry.bindings = [
    { ...onKey("agent-1"), returnTo: null },                 // the user chose the key
    { ...onSubscription("agent-2"), returnTo: "a" },         // not on a key
    { ...onKey("agent-3"), returnTo: "a", status: "switching" },
  ];
  await keyReturn.check(paseo);
  expect(switchTo).not.toHaveBeenCalled();
});
it("runs one return per agent at a time", async () => {
  const gate = deferred(); switchTo.mockReturnValueOnce(gate.promise);
  const first = keyReturn.check(paseo, "agent-1"), second = keyReturn.check(paseo);
  gate.resolve(); await Promise.all([first, second]);
  expect(switchTo).toHaveBeenCalledTimes(1);
});
it("tries again on the next trigger after a refusal", async () => {
  switchTo.mockRejectedValueOnce(new SwitchRefusal("Wait for the agent to finish its response."));
  await keyReturn.check(paseo); await keyReturn.check(paseo);
  expect(switchTo).toHaveBeenCalledTimes(2);
});
// tests/usage.test.ts
it("tells a listener about each stored reading, and survives a throwing one", async () => {
  const onReading = vi.fn(() => { throw new Error("listener"); });
  const service = createUsageService({ getAccounts, fetchUsage: okFetch, onReading });
  await service.refresh("a");
  expect(onReading).toHaveBeenCalledWith(expect.objectContaining({ accountId: "a", status: "ok" }));
  expect((await service.list()).find(s => s.accountId === "a")?.status).toBe("ok");
});
```

- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS; full suite → PASS.
- [ ] **Step 5:** Commit: `Return agents from a key once a subscription has room`.

### Task 10: Wire failover and return into the hooks

**Files:**
- Modify: `index.server.ts`
- Test: `tests/server-hooks.test.ts`

**Interfaces:**
- Consumes: Tasks 6–9.
- Changes:
  - Keep `latestPaseo: PaseoApi | null`, set at the start of the `accounts.list`, `usage.list` handlers and of the `agent.session_open`, `agent.created`, `agent.turn_ended` hooks.
  - Build one `KeyReturn` with `read: () => controller.store.read()`, `usage: () => controller.usage.list()`, `model` from `paseo.agents.ref(id).refresh()` (`runtimeInfo?.model || model || null`), `switchTo: (p, id, acc) => controller.switcher(p).switchTo(id, acc).then(() => {})`, `note: appendAccountNote`.
  - `controller.onReading(snapshot => { if (latestPaseo) void keyReturn.check(latestPaseo).catch(log) })`.
  - `agent.turn_ended`: for Claude/Codex and `outcome.kind !== "canceled"`, first `void keyReturn.check(paseo, agent.id).catch(log)`; then the existing failover path with `failoverDecision({..., keys: latest.keyFallback[provider] && latest.fallback[provider]})`, `toPaid: offer?.kind === "apiKey" || undefined` on the row, and `guard.allow/record(..., exempt = offer?.kind === "apiKey")`.
  - `failover.apply`: the row it builds carries `toPaid` from the target's kind.
  - Remove the listener in the plugin's cleanup.

- [ ] **Step 1: Write the failing tests** in the existing `server-hooks` style:

```ts
// Each case: Codex agent on used-up "a", "b" used up too, key "k" ready; failed turn reported through agent.turn_ended.
it("switches a used-up chat to a key automatically when keys and automatic switching are on", async () => {
  // keyFallback.codex = true, autoFailover.codex = true
  expect(lastRow()).toMatchObject({ state: "auto", toId: "k", toPaid: true });
  expect(switchTo).toHaveBeenCalledWith("agent-1", "k");
});
it("offers the key with a button when only keys are on", async () => {
  expect(lastRow()).toMatchObject({ state: "offered", toId: "k", toPaid: true });
  expect(switchTo).not.toHaveBeenCalled();
});
it("says no other account has room when keys are off", async () => {
  expect(lastRow()).toMatchObject({ state: "none", toId: null });
});
it("checks a key agent for its way back at the end of each turn, not after a canceled one", async () => {
  await turnEnded({ kind: "completed" });  expect(keyReturnCheck).toHaveBeenCalledWith(paseo, "agent-1");
  keyReturnCheck.mockClear();
  await turnEnded({ kind: "canceled", reason: "user" });  expect(keyReturnCheck).not.toHaveBeenCalled();
});
it("checks key agents again after a reading arrives, once a Paseo context is known", async () => {
  emitReading(okSnapshot("a"));  expect(keyReturnCheck).not.toHaveBeenCalled();   // no hook or handler seen yet
  await listAccounts();  emitReading(okSnapshot("a"));  expect(keyReturnCheck).toHaveBeenCalledWith(paseo);
});
```

- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS; full suite → PASS.
- [ ] **Step 5:** Commit: `Offer keys on a used-up limit and bring agents back from them`.

### Task 11: Accounts screen

**Files:**
- Create: `client/add-key.tsx`
- Modify: `client/accounts.tsx`, `client/account-card.tsx`, `client/format.ts`
- Test: `tests/ui-add-key.test.ts` (create), `tests/ui-account-card.test.ts`, `tests/ui-format.test.ts`

**Interfaces:**
- Consumes: `addApiKey`, `replaceApiKey`, `setKeyFallback`, `checkLogin`, `renameAccount`, `removeAccount` RPCs; `Account.kind`, `Account.keyHint`, `AccountState.keyFallback`.
- Produces:
  - `client/format.ts`: `PAID_TAG = "API key · paid per token"`; `isKey(account: Pick<Account, "kind">): boolean`; `accountStatus` for keys: `ready` → `{ text: "Key valid", tone: "success" }`, `needs_auth` → `{ text: "Key rejected", tone: "danger" }`, else `{ text: "Key not verified", tone: "warning" }`; `SPEND_LIMITS: Record<Provider, { console: string; url: string }>` (console names `"Anthropic Console"`, `"OpenAI Platform"`; URLs checked by opening them before committing, per the spec).
  - `client/add-key.tsx`: `AddKeyForm({ provider, theme, host, onClose, onAdded })` (name + secure key field) and `ReplaceKeyForm({ account, theme, host, onClose })` (secure key field). Both clear the key field after every submit, show RPC errors inline, and show the spend-limit sentence: `"Balance not available. Set a monthly spend limit in the <console> to your monthly credits."` with an **Open spend limits** link via the existing external-link helper.
  - `AccountCard` for a key: title + `` `${PAID_TAG} · ${keyHint}` `` + status; the spend-limit sentence; actions **Check** (`auth.check`), **Replace key**, **Rename**, **Remove**; no limits, no sign-in, no **Make default**. Copy under Replace: `"Running agents use the new key from their next start."`
  - `accounts.tsx`, per provider: subscription cards; an `"API keys"` heading with key cards and an **Add API key** inline action (shown while the provider CLI is available); the settings card shows when there are 2+ subscriptions or any key. New `SettingsSwitch` with the fixed label, title and hint (Global Constraints), shown when the provider has a key, `disabled` with hint `"Off while Always use the default is on."` when `fallback[provider]` is false. `"No accounts."` counts subscriptions only.

- [ ] **Step 1: Write the failing tests**

```ts
it("adds a key and forgets the typed value whatever the answer", async () => {
  // render AddKeyForm, set name "Backup", key KEY, press Add
  expect(fixture.rpc).toHaveBeenCalledWith("accounts.add-key", { provider: "claude", label: "Backup", key: KEY });
  expect(keyFieldValue()).toBe("");
});
it("shows a key card with its paid tag and no limits or default action", () => {
  const tree = mountKey({ kind: "apiKey", keyHint: "…a1b2" }).render();
  expect(text(tree)).toContain("API key · paid per token · …a1b2");
  expect(button(tree, "Make default")).toBeUndefined();
  expect(button(tree, "Replace key")).toBeDefined();
});
it("describes a key's state in key terms", () => {
  expect(accountStatus({ ...key, authStatus: "ready" }, undefined)).toEqual({ text: "Key valid", tone: "success" });
  expect(accountStatus({ ...key, authStatus: "needs_auth" }, undefined)).toEqual({ text: "Key rejected", tone: "danger" });
});
```

- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS; full suite → PASS.
- [ ] **Step 5:** Commit: `Add API keys to the Accounts screen`.

### Task 12: Switcher, composer chip, Command Center

**Files:**
- Modify: `client/format.ts`, `client/switcher.tsx`, `client/runtime.ts`, `client/command.ts`
- Test: `tests/ui-format.test.ts`, `tests/ui-pill.test.ts`, `tests/ui-command.test.ts`

**Interfaces:**
- Produces:
  - `switcherCandidates(state: AccountState, provider: Provider): Account[]`: the provider's subscriptions in registry order, then its keys. `AgentSwitcher` uses it and shows `PAID_TAG` on key rows.
  - The composer chip of an agent on a key reads `` `${label} · paid per token` `` instead of the usage summary.
  - `defaultCommands` skips keys.

- [ ] **Step 1: Write the failing tests**

```ts
expect(switcherCandidates(state, "claude").map(a => a.id)).toEqual(["system-claude", "work", "backup-key"]);
expect(defaultCommands(stateWithKey).some(c => c.accountId === "backup-key")).toBe(false);
// ui-pill: an agent bound to a key → pill label "Backup · paid per token"
```

- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS; full suite → PASS.
- [ ] **Step 5:** Commit: `Mark keys as paid in the switcher and the chat`.

### Task 13: Documentation

**Files:**
- Modify: `README.md`, `OVERVIEW.md`, `OVERVIEW.zh-CN.md`, `docs/architecture.md`, `docs/installation.md`, `CHANGELOG.md`

- [ ] **Step 1:** Replace "API keys are not supported" with what keys do: reserve after subscriptions run out (opt-in), return when a limit resets, paid per token, no balance or spend shown, set a monthly spend limit in the provider console, official endpoints only, key file location and mode, Codex `forced_login_method = "api"` in key profiles.
- [ ] **Step 2:** `docs/architecture.md`: add the key row to the profile table, `keyFallback`/`returnTo` to stored data, keys to the selection Mermaid diagram, the return loop as a new subsection with its own Mermaid flowchart (triggers → `returnTarget` → `switchTo` → note), the guard exemption, and keys' absence from the usage monitor and Paseo's Usage view.
- [ ] **Step 3:** `docs/installation.md`: "Add an API key" and "Set a spend limit" steps. `OVERVIEW.zh-CN.md` mirrors `OVERVIEW.md`. `CHANGELOG.md`: an Unreleased entry.
- [ ] **Step 4:** `npm test` (the release and package tests read these files) → PASS.
- [ ] **Step 5:** Commit: `Document API key accounts`.

### Task 14: Verification

- [ ] **Step 1:** `npm run check` → build, typecheck and all tests PASS; paste the summary line.
- [ ] **Step 2:** `git status` shows no stray files; `grep -rn "sk-ant-\|sk-proj-" --include=*.ts --include=*.md .` finds no real-looking key.
- [ ] **Step 3:** `paseo plugin ls` and check where `account-switcher` is installed from. Reload it (`paseo plugin reload account-switcher`) only with the owner's go-ahead, since running agents depend on it; then `paseo plugin ls` shows `running`.
- [ ] **Step 4 (owner, real keys, small cost):** the spec's live checks: Claude Code under Paseo uses `ANTHROPIC_API_KEY` without an approval prompt; a Codex key profile starts and no `codex app-server` runs for it; the full cycle used up → key → reset → idle agent returns within seconds and a busy one at its turn end; a running Codex agent after **Replace key**; what Paseo's usage popover shows for a key agent. Record results in `docs/verification.md`.
- [ ] **Step 5:** Hand over through superpowers:finishing-a-development-branch.
