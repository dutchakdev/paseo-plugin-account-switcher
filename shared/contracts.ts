import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const ProviderSchema = z.enum(["claude", "codex", "cursor"]);
export type Provider = z.infer<typeof ProviderSchema>;
const ApiKeyProviderSchema = ProviderSchema.exclude(["cursor"]);
export type ApiKeyProvider = z.infer<typeof ApiKeyProviderSchema>;
export const cliName: Record<Provider, string> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor" };
export const missingCli = (provider: Provider): string => `${cliName[provider]} CLI was not found on the daemon. Install it or configure its command in Paseo, then reload the plugin.`;
export const LoginModeSchema = z.enum(["device", "browser"]);
export const LoginSessionSchema = z.object({
  id: z.string(), accountId: z.string(), provider: ProviderSchema, mode: LoginModeSchema,
  status: z.enum(["starting", "waiting", "verifying", "confirm", "complete", "error"]),
  confirmation: z.object({ id: z.string().uuid(), email: z.string(), organization: z.string(), chats: z.number().int().nonnegative() }).optional(),
  authorizationUrl: z.string().nullable(), userCode: z.string().nullable(),
  canSubmitCode: z.boolean(), error: z.string().nullable(), expiresAt: z.string().nullable(),
});
export type LoginSession = z.infer<typeof LoginSessionSchema>;
export const AccountKindSchema = z.enum(["subscription", "apiKey"]);
export type AccountKind = z.infer<typeof AccountKindSchema>;
export const AccountSchema = z.object({
  id: z.string(), provider: ProviderSchema, label: z.string(),
  kind: AccountKindSchema.default("subscription"),
  canRestart: z.boolean().optional(),
  boundSignIn: z.enum(["verify", "confirm", "separate"]).optional(),
  keyHint: z.string().nullable().optional(),
  source: z.enum(["managed", "system"]), email: z.string().nullable(),
  plan: z.string().nullable(), authStatus: z.enum(["ready", "needs_auth", "unknown", "error"]),
  createdAt: z.string(),
  login: z.union([z.object({sessionId:z.string(),mode:LoginModeSchema}),z.object({workspaceId:z.string(),terminalId:z.string()})]).nullable().optional(),
});
export type Account = z.infer<typeof AccountSchema>;
export const BindingSchema = z.object({
  agentId: z.string(), provider: ProviderSchema,
  currentAccountId: z.string().nullable(), pendingAccountId: z.string().nullable(),
  status: z.enum(["ready", "switching", "error"]), error: z.string().nullable(),
});
export type Binding = z.infer<typeof BindingSchema>;
// `available`: the daemon found the provider CLI. `integrated`: its launches go through the account launcher.
export const ProviderStatusSchema = z.object({ available: z.boolean(), integrated: z.boolean() });
export type ProviderStatus = z.infer<typeof ProviderStatusSchema>;
export const StateSchema = z.object({
  accounts: z.array(AccountSchema), bindings: z.array(BindingSchema),
  defaults: z.object({ claude: z.string().nullable(), codex: z.string().nullable(), cursor: z.string().nullable() }),
  fallback: z.object({ claude: z.boolean(), codex: z.boolean() }).default({ claude: true, codex: true }),
  autoFailover: z.object({ claude: z.boolean(), codex: z.boolean() }).default({ claude: false, codex: false }),
  keyFallback: z.object({ claude: z.boolean(), codex: z.boolean() }).default({ claude: false, codex: false }),
  integration: z.object({ enabled: z.boolean(), error: z.string().nullable() }),
  providers: z.object({ claude: ProviderStatusSchema, codex: ProviderStatusSchema, cursor: ProviderStatusSchema }),
});
export type AccountState = z.infer<typeof StateSchema>;
export const UsageWindowSchema = z.object({
  id: z.string(), label: z.string(), usedPercent: z.number().nullable(),
  windowDurationMins: z.number().nullable(), resetsAt: z.string().nullable(),
  // Provider-reported amounts behind the percentage, such as "3,765 of 5,000 credits left".
  detail: z.string().nullable().optional(),
  // What a full window stops: every request of the account, one model's requests, or extra paid usage.
  scope: z.enum(["account", "model", "spend"]).optional(),
});
export type UsageWindow = z.infer<typeof UsageWindowSchema>;
export const UsageSnapshotSchema = z.object({
  accountId: z.string(), provider: ProviderSchema,
  status: z.enum(["ok", "stale", "needs_auth", "unavailable"]),
  plan: z.string().nullable(), windows: z.array(UsageWindowSchema),
  // Model IDs the account's plan offers; null or absent when the provider does not list them.
  models: z.array(z.string()).nullable().optional(),
  // The provider's own verdict that ordinary usage is allowed (Codex `ordinaryUsageAllowed`); null when not reported.
  usageAllowed: z.boolean().nullable().optional(),
  fetchedAt: z.string().nullable(), checkedAt: z.string(), nextRetryAt: z.string().nullable(),
  error: z.string().nullable(),
});
export type UsageSnapshot = z.infer<typeof UsageSnapshotSchema>;
const Empty = z.object({});
const AccountId = z.object({ accountId: z.string().min(1) });
export const ApiKeySchema = z.string().trim().min(20).max(512).regex(/^[A-Za-z0-9_-]+$/, "An API key has only letters, digits, - and _.");
export const listAccounts = defineRpc({ name: "accounts.list", input: Empty, output: StateSchema });
export const addAccount = defineRpc({ name: "accounts.add", input: z.object({ provider: ProviderSchema, label: z.string().trim().min(1).max(80) }), output: AccountSchema });
export const addApiKey = defineRpc({ name: "accounts.add-key", input: z.object({ provider: ApiKeyProviderSchema, label: z.string().trim().min(1).max(80), key: ApiKeySchema }), output: AccountSchema });
export const replaceApiKey = defineRpc({ name: "accounts.replace-key", input: AccountId.extend({ key: ApiKeySchema }), output: AccountSchema });
export const renameAccount = defineRpc({ name: "accounts.rename", input: AccountId.extend({ label: z.string().trim().min(1).max(80) }), output: AccountSchema });
export const removeAccount = defineRpc({ name: "accounts.remove", input: AccountId, output: Empty });
export const setDefaultAccount = defineRpc({ name: "accounts.default", input: z.object({ provider: ProviderSchema, accountId: z.string().nullable() }), output: Empty });
export const setFallback = defineRpc({ name: "accounts.fallback", input: z.object({ provider: ApiKeyProviderSchema, enabled: z.boolean() }), output: Empty });
export const setAutoFailover = defineRpc({ name: "accounts.auto-failover", input: z.object({ provider: ApiKeyProviderSchema, enabled: z.boolean() }), output: Empty });
export const setKeyFallback = defineRpc({ name: "accounts.key-fallback", input: z.object({ provider: ApiKeyProviderSchema, enabled: z.boolean() }), output: Empty });
export const startLogin = defineRpc({ name: "auth.start", input: AccountId.extend({ mode: LoginModeSchema.optional() }), output: LoginSessionSchema });
export const getLoginStatus = defineRpc({ name: "auth.status", input: AccountId.extend({ sessionId: z.string().min(1) }), output: LoginSessionSchema });
export const confirmLogin = defineRpc({ name: "auth.confirm", input: AccountId.extend({ sessionId: z.string().min(1), confirmationId: z.string().uuid() }), output: LoginSessionSchema });
export const submitLoginCode = defineRpc({ name: "auth.submit-code", input: AccountId.extend({ sessionId: z.string().min(1), code: z.string().trim().min(1).max(2048) }), output: LoginSessionSchema });
export const checkLogin = defineRpc({ name: "auth.check", input: AccountId, output: AccountSchema });
export const cancelLogin = defineRpc({ name: "auth.cancel", input: AccountId.extend({ sessionId: z.string().min(1).optional() }), output: AccountSchema });
export const prepareSwitch = defineRpc({ name: "switch.prepare", input: z.object({ agentId: z.string().min(1), accountId: z.string().nullable() }), output: BindingSchema });
// `accountId`: the selection the caller saw; the switch is refused when another client changed it since.
export const applySwitch = defineRpc({ name: "switch.apply", input: z.object({ agentId: z.string().min(1), accountId: z.string().min(1).optional() }), output: BindingSchema });
// Applies the switch a failover row offers; `rowId` is that row, which shows the outcome. `fromId`: the account the offer
// moves the agent from; the switch is refused when the agent no longer runs on it.
export const applyFailover = defineRpc({ name: "failover.apply", input: z.object({ agentId: z.string().min(1), accountId: z.string().min(1), rowId: z.string().min(1), fromId: z.string().min(1).optional() }), output: Empty });
export const setIntegration = defineRpc({ name: "integration.set", input: z.object({ enabled: z.boolean() }), output: StateSchema });
export const listUsage = defineRpc({ name: "usage.list", input: z.object({ visible: z.boolean().optional() }), output: z.object({ accounts: z.array(UsageSnapshotSchema), checksOff: z.boolean().optional() }) });
export const refreshUsage = defineRpc({ name: "usage.refresh", input: z.object({ accountId: z.string().optional() }), output: z.object({ accounts: z.array(UsageSnapshotSchema), checksOff: z.boolean().optional() }) });
