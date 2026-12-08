# Recover a bound subscription account

## User contract

A successful sign-in by the original subscriber restores the managed account and preserves every agent binding, including archived agents. A different subscriber, a cancelled attempt, failed verification, or a failed credential write leaves the existing login and bindings intact. An account without sufficient prior identity evidence keeps the existing switch-away flow.

Removal is a separate operation. Show how many stopped archived chats would switch to Current CLI. Confirmation covers precisely the displayed set. If another binding, a process, a default, a pending switch, or a changed preview blocks removal, keep all bindings. If a chat only had the removed account selected, clear the selection and retain its current account.

## Implementation order

1. Enroll a private subscriber fingerprint at a successful managed-account check before an agent becomes bound. Keep it across sign-out. Require both Claude email and organization, or matching Codex user and workspace evidence. Never enroll from a bound legacy profile. Clear ambiguous evidence.
2. Reserve a session-specific temporary profile before starting the official login CLI. Persist its identity and phase, and use the same watchdog and cancellation lifecycle as ordinary sign-in. No running launcher should resolve this profile. Verify profile paths and the effective credential namespace before any provider operation. For Claude on macOS, verify the derived temporary Keychain service differs from every live service.
3. After confirmed CLI exit, verify the provider identity in the temporary profile. Bind verification to the credential bytes to be promoted and revalidate the reservation and destination version. The Codex workspace ID alone cannot authorize promotion. A CLI success message alone cannot authorize it either.
4. On file-backed providers, prepare the verified credential file with private permissions and publish by atomic rename. On macOS Claude, validate the native credential store and account metadata together. Preserve the existing item's access controls and keep secrets out of process arguments, logs, and receipts. Journal the transition so a restart can resolve whether promotion occurred without repeating it or discarding a newer credential. Retry cleanup of the temporary profile and its Keychain item after confirmed process exit.
5. For removal, coordinate launcher admission with the removal reservation. Snapshot and receipt checks alone leave a gap for a concurrent unarchive. Validate the preview again under that reservation and publish the registry change once. Attempt reversible preparation before publication and journal post-publication cleanup.

## Acceptance

- Two Codex members of one workspace, two Claude organizations for one email, and two distinct users of one organization.
- Successful recovery with idle and archived agents. Verify that the exact bindings survive and the next provider call uses the recovered subscription.
- Missing baseline, redirected profile, inaccessible Keychain, stale session receipt, credential rotation, and failed persistence at each phase.
- Cancel or restart during login, verification, promotion, and cleanup. Verify either the original login or the already-verified replacement and no orphaned reusable temporary credential.
- Mixed live and archived bindings, changed preview, pending-only selection, and concurrent unarchive during removal.
- Synthetic fixtures for fault injection. Before release, exercise the official CLI against dedicated test subscriptions on Linux and macOS, including Keychain-backed Claude. Record only sanitized results.
