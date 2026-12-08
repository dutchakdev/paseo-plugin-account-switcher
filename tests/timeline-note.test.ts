import { describe, expect, it } from "vitest";
import { AccountNoteSchema, noteText } from "../shared/timeline";

describe("account notes in the chat timeline", () => {
  it("describes a switch the user applied", () => {
    expect(noteText({ kind: "switched", from: "Work", to: "Second", reason: null })).toBe("Account switched from Work to Second.");
    expect(noteText({ kind: "switched", from: null, to: "Second", reason: null })).toBe("Account switched to Second.");
  });
  it("says why a new agent did not start on the default", () => {
    expect(noteText({ kind: "started", from: "Work", to: "Second", reason: "exhausted" })).toBe("Starting on Second: the default Work has used up a limit.");
    expect(noteText({ kind: "started", from: "Work", to: "Second", reason: "model" })).toBe("Starting on Second: the default Work's plan does not offer this agent's model.");
    expect(noteText({ kind: "started", from: "Work", to: "Second", reason: "sign-in" })).toBe("Starting on Second: the default Work needs sign-in.");
    expect(noteText({ kind: "started", from: "Work", to: "Second", reason: "unverified" })).toBe("Starting on Second: the default Work could not be checked.");
    expect(noteText({ kind: "started", from: "Work", to: "Second", reason: "requested" })).toBe("Starting on Second: named when the agent was created, instead of the default Work.");
    expect(noteText({ kind: "started", from: null, to: "Second", reason: "requested" })).toBe("Starting on Second.");
    expect(noteText({ kind: "started", from: "Work", to: "Backup", reason: "key" })).toBe("Starting on the API key Backup: every subscription is used up.");
  });
  it("tags a paid target on a switch and on a start that is not already about a key", () => {
    expect(noteText({ kind: "switched", from: "Work", to: "Backup", reason: null, toPaid: true })).toBe("Account switched from Work to Backup (API key, paid per token).");
    expect(noteText({ kind: "switched", from: null, to: "Backup", reason: null, toPaid: true })).toBe("Account switched to Backup (API key, paid per token).");
    expect(noteText({ kind: "started", from: "Work", to: "Backup", reason: "requested", toPaid: true })).toBe("Starting on Backup (API key, paid per token): named when the agent was created, instead of the default Work.");
    expect(noteText({ kind: "started", from: "Work", to: "Backup", reason: "key", toPaid: true })).toBe("Starting on the API key Backup: every subscription is used up.");
    expect(noteText({ kind: "switched", from: "Work", to: "Second", reason: null, toPaid: false })).toBe("Account switched from Work to Second.");
  });
  it("describes returning to a subscription after its limit resets", () => {
    expect(noteText({ kind: "returned", from: "Backup", to: "Work", reason: null })).toBe("Back on Work: its limit reset.");
    expect(AccountNoteSchema.safeParse({ kind: "started", from: "Work", to: "Backup", reason: "key" }).success).toBe(true);
    expect(AccountNoteSchema.safeParse({ kind: "returned", from: "Backup", to: "Work", reason: null }).success).toBe(true);
  });
  it("rejects data from another shape rather than rendering it", () => {
    expect(AccountNoteSchema.safeParse({ kind: "switched", to: "Second" }).success).toBe(false);
  });
});
