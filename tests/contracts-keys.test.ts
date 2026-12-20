import { describe, expect, it } from "vitest";
import {
  AccountKindSchema,
  AccountSchema,
  ApiKeySchema,
  StateSchema,
  addApiKey,
  replaceApiKey,
  setKeyFallback,
} from "../shared/contracts";

describe("API key contracts", () => {
  it("trims a pasted key and refuses foreign characters", () => {
    expect(addApiKey.input.parse({ provider: "claude", label: "B", key: "  sk-test-FAKE0000000000000\n" }).key).toBe("sk-test-FAKE0000000000000");
    expect(() => addApiKey.input.parse({ provider: "claude", label: "B", key: "sk-test FAKE 0000000000000" })).toThrow("An API key has only letters, digits, - and _.");
    expect(() => addApiKey.input.parse({ provider: "claude", label: "B", key: "sk-test-FAKE000000000000!" })).toThrow("An API key has only letters, digits, - and _.");
    expect(() => addApiKey.input.parse({ provider: "claude", label: "B", key: "short" })).toThrow();
    expect(() => ApiKeySchema.parse("a".repeat(19))).toThrow();
    expect(ApiKeySchema.parse("a".repeat(20))).toBe("a".repeat(20));
    expect(ApiKeySchema.parse("a".repeat(512))).toBe("a".repeat(512));
    expect(() => ApiKeySchema.parse("a".repeat(513))).toThrow();
  });

  it("defines addApiKey, replaceApiKey, and setKeyFallback RPC contracts", () => {
    expect(addApiKey.name).toBe("accounts.add-key");
    expect(addApiKey.input.parse({ provider: "codex", label: "  Backup  ", key: "sk-test-FAKE_0000000000000" })).toEqual({
      provider: "codex",
      label: "Backup",
      key: "sk-test-FAKE_0000000000000",
    });
    expect(() => addApiKey.input.parse({ provider: "claude", label: "   ", key: "sk-test-FAKE0000000000000" })).toThrow();
    expect(() => addApiKey.input.parse({ provider: "claude", label: "x".repeat(81), key: "sk-test-FAKE0000000000000" })).toThrow();

    expect(replaceApiKey.name).toBe("accounts.replace-key");
    expect(replaceApiKey.input.parse({ accountId: "acc-1", key: "  sk-test-FAKE0000000000000  " })).toEqual({
      accountId: "acc-1",
      key: "sk-test-FAKE0000000000000",
    });
    expect(() => replaceApiKey.input.parse({ accountId: "", key: "sk-test-FAKE0000000000000" })).toThrow();

    expect(setKeyFallback.name).toBe("accounts.key-fallback");
    expect(setKeyFallback.input.parse({ provider: "claude", enabled: true })).toEqual({ provider: "claude", enabled: true });
    expect(setKeyFallback.output.parse({})).toEqual({});
  });

  it("defaults AccountSchema kind to subscription, supports keyHint, and defaults StateSchema keyFallback", () => {
    expect(AccountKindSchema.parse("subscription")).toBe("subscription");
    expect(AccountKindSchema.parse("apiKey")).toBe("apiKey");
    expect(() => AccountKindSchema.parse("other")).toThrow();

    const parsed = AccountSchema.parse({
      id: "acc-1",
      provider: "claude",
      label: "Backup",
      source: "managed",
      email: null,
      plan: "API key",
      authStatus: "ready",
      createdAt: "2026-01-01T00:00:00.000Z",
      keyHint: "…1234",
      models: ["claude-sonnet-4-5"],
      home: "/tmp/home",
      identityKey: "apikey:0123456789abcdef",
    });
    expect(parsed.kind).toBe("subscription");
    expect(parsed.keyHint).toBe("…1234");
    expect(parsed).not.toHaveProperty("models");
    expect(parsed).not.toHaveProperty("home");
    expect(parsed).not.toHaveProperty("identityKey");

    const state = StateSchema.parse({
      accounts: [],
      bindings: [],
      defaults: { claude: null, codex: null, cursor: null },
      integration: { enabled: false, error: null },
      providers: {
        claude: { available: true, integrated: false },
        codex: { available: true, integrated: false },
        cursor: { available: false, integrated: false },
      },
    });
    expect(state.keyFallback).toEqual({ claude: false, codex: false });
  });
});
