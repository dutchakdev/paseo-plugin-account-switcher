import type { Provider, UsageSnapshot } from "../shared/contracts";
import type { AccountNote } from "../shared/timeline";
import type { PaseoApi } from "./paseo-api";
import { returnTarget } from "./selection";
import type { Registry, StoredAccount, StoredBinding } from "./store";
import { SwitchRefusal, type ExpectedBinding } from "./switching";

export interface KeyReturnDependencies {
  read(): Promise<Registry>;
  usage(): Promise<UsageSnapshot[]>;
  current(paseo: PaseoApi, agentId: string, provider: Provider, registry: Registry): Promise<string | null>;
  model(paseo: PaseoApi, agentId: string): Promise<string | null>;
  switchTo(paseo: PaseoApi, agentId: string, accountId: string, expected: ExpectedBinding): Promise<void>;
  note(paseo: PaseoApi, agentId: string, note: AccountNote): Promise<void>;
  now?(): number;
}

type Candidate = { binding: StoredBinding; keyAccount: StoredAccount };

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const singleLine = (text: string) => text.replace(/\s+/g, " ").trim();
const eligible = (binding: StoredBinding) => (binding.status === "ready" && binding.pendingAccountId === null) || binding.status === "error";
const sameSnapshot = (binding: StoredBinding, provider: Provider, expected: ExpectedBinding) =>
  binding.provider === provider
  && binding.status === expected.status
  && binding.currentAccountId === expected.currentAccountId
  && binding.launchAccountId === expected.launchAccountId
  && binding.pendingAccountId === expected.pendingAccountId
  && binding.returnTo === expected.returnTo;

/** How long an agent is left alone after a return failed for a reason other than a refusal. */
const FAILURE_BACKOFF_MS = 10 * 60_000;

export class KeyReturn {
  private readonly active = new Set<string>();
  /** When a return last failed unexpectedly, by agent. In memory, like `active`. */
  private readonly failedAt = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly deps: KeyReturnDependencies) {
    this.now = deps.now ?? Date.now;
  }

  /** Moves agents that reached a key without the user's choice back to a subscription with room. `agentId` limits it to one agent. */
  async check(paseo: PaseoApi, agentId?: string): Promise<void> {
    if (agentId !== undefined && this.active.has(agentId)) return;
    let registry: Registry;
    try {
      registry = await this.deps.read();
    } catch (error) {
      console.error(`Could not read accounts for API key return: ${errorMessage(error)}`);
      return;
    }
    if (!registry.integration.enabled) return;
    const claimed: Candidate[] = [];
    const now = this.now();
    for (const [id, at] of this.failedAt) if (now - at >= FAILURE_BACKOFF_MS) this.failedAt.delete(id);
    for (const binding of registry.bindings) {
      if (this.failedAt.has(binding.agentId)) continue;
      if (agentId !== undefined && binding.agentId !== agentId) continue;
      if (binding.returnTo === null || !eligible(binding)) continue;
      if (!registry.integration.providers.includes(binding.provider)) continue;
      const accountId = binding.currentAccountId ?? binding.launchAccountId;
      if (!accountId) continue;
      const keyAccount = registry.accounts.find(a => a.id === accountId && a.provider === binding.provider && a.kind === "apiKey");
      if (!keyAccount || this.active.has(binding.agentId)) continue;
      this.active.add(binding.agentId);
      claimed.push({ binding, keyAccount });
    }
    if (!claimed.length) return;
    let usage: UsageSnapshot[];
    try {
      usage = await this.deps.usage();
    } catch (error) {
      for (const candidate of claimed) this.active.delete(candidate.binding.agentId);
      console.error(`Could not read usage for API key return: ${errorMessage(error)}`);
      return;
    }
    await Promise.all(claimed.map(async candidate => {
      try {
        await this.returnOne(paseo, registry, usage, candidate);
      } finally {
        this.active.delete(candidate.binding.agentId);
      }
    }));
  }

  private async returnOne(paseo: PaseoApi, registry: Registry, usage: UsageSnapshot[], candidate: Candidate): Promise<void> {
    const { binding, keyAccount } = candidate;
    let confirmed: string | null;
    try {
      confirmed = await this.deps.current(paseo, binding.agentId, binding.provider, registry);
    } catch (error) {
      console.error(`Could not confirm account for agent ${binding.agentId}: ${errorMessage(error)}`);
      return;
    }
    if (confirmed !== keyAccount.id) return;
    let afterConfirm: Registry;
    try {
      afterConfirm = await this.deps.read();
    } catch (error) {
      console.error(`Could not re-read accounts for agent ${binding.agentId}: ${errorMessage(error)}`);
      return;
    }
    if (!afterConfirm.integration.enabled || !afterConfirm.integration.providers.includes(binding.provider)) return;
    const snapshot = afterConfirm.bindings.find(b => b.agentId === binding.agentId);
    if (!snapshot || snapshot.provider !== binding.provider || snapshot.returnTo === null || !eligible(snapshot)) return;
    if ((snapshot.currentAccountId ?? snapshot.launchAccountId) !== keyAccount.id) return;
    const confirmedKey = afterConfirm.accounts.find(a => a.id === keyAccount.id && a.provider === snapshot.provider && a.kind === "apiKey");
    if (!confirmedKey) return;
    const expected: ExpectedBinding = {
      status: snapshot.status,
      currentAccountId: snapshot.currentAccountId,
      launchAccountId: snapshot.launchAccountId,
      pendingAccountId: snapshot.pendingAccountId,
      returnTo: snapshot.returnTo,
    };
    let model: string | null;
    try {
      model = await this.deps.model(paseo, snapshot.agentId);
    } catch (error) {
      console.error(`Could not read model for agent ${snapshot.agentId}: ${errorMessage(error)}`);
      return;
    }
    const accounts = afterConfirm.accounts.filter(a => a.provider === snapshot.provider);
    const targetId = returnTarget({
      returnTo: expected.returnTo,
      defaultId: afterConfirm.defaults[snapshot.provider],
      fromId: confirmedKey.id,
      accounts,
      usage,
      model,
      now: this.now(),
    });
    if (!targetId) return;
    const target = accounts.find(a => a.id === targetId);
    if (!target) return;
    let latest: Registry;
    try {
      latest = await this.deps.read();
    } catch (error) {
      console.error(`Could not re-read accounts for agent ${snapshot.agentId}: ${errorMessage(error)}`);
      return;
    }
    if (!latest.integration.enabled || !latest.integration.providers.includes(snapshot.provider)) return;
    const current = latest.bindings.find(b => b.agentId === snapshot.agentId);
    if (!current || !sameSnapshot(current, snapshot.provider, expected)) return;
    try {
      await this.deps.switchTo(paseo, snapshot.agentId, target.id, expected);
    } catch (error) {
      if (error instanceof SwitchRefusal) {
        console.log(`Could not return agent ${snapshot.agentId} from API key: ${singleLine(error.message)}`);
      } else {
        console.error(`Could not return agent ${snapshot.agentId} from API key: ${errorMessage(error)}`);
        this.failedAt.set(snapshot.agentId, this.now());
      }
      return;
    }
    try {
      await this.deps.note(paseo, snapshot.agentId, { kind: "returned", from: confirmedKey.label, to: target.label, reason: null });
    } catch (error) {
      console.error(`Could not add return note for agent ${snapshot.agentId}: ${errorMessage(error)}`);
    }
  }
}
