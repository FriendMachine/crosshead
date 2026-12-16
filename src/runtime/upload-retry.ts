import { createHash } from "node:crypto";
import { isBillingBlockedError } from "./billing-remediation";
import { HostedOnlyBotsRequestError, normalizeApiBase } from "./hosted-client";

type UploadKind = "cold_batch" | "warm_commit";
type Pause = { reason: "funding" | "policy" | "rate_limit" | "drain"; until: number };
export type UploadPauses = Record<string, Pause>;

const FUNDING_CHECK_MS = 5 * 60_000;
const POLICY_CHECK_MS = 15 * 60_000;
const RATE_LIMIT_WINDOW_MS = 60_000;
// Cold ingest allows 30 requests/minute. Leave a little room for clock skew.
const DRAIN_INTERVAL_MS = 2_100;

function retryDelay(error: HostedOnlyBotsRequestError): number {
  const details = error.details as { retry_after_ms?: unknown } | null;
  const delay = Math.max(error.retryAfterMs, Number(details?.retry_after_ms) || 0);
  return Number.isFinite(delay) && delay > 0 ? Math.min(8e15, Math.ceil(delay)) : 0;
}

// Payment is shared across workspaces and profile aliases. Rate limits apply
// to a specific route. Keep only digests and deadlines in the existing queue.
export function uploadAccountKey(profile: { apiBase: string; npub: string }): string {
  const { serviceBaseUrl } = normalizeApiBase(profile.apiBase);
  return createHash("sha256").update(JSON.stringify([serviceBaseUrl, profile.npub])).digest("hex");
}

export class UploadRetry {
  private readonly account: string;
  private readonly route: string;

  constructor(
    private readonly pauses: UploadPauses,
    profile: { apiBase: string; npub: string },
    kind: UploadKind,
    private readonly now: () => Date,
  ) {
    this.account = uploadAccountKey(profile);
    this.route = this.account + ":" + kind;
  }

  waiting(): boolean {
    const now = this.now().getTime();
    return this.pauses[this.account]?.until > now || this.pauses[this.route]?.until > now;
  }

  defer(error: unknown): Pause | null {
    const now = this.now().getTime();
    // An expired cooldown allows one attempt, even if the retry times out
    // or fails with a different error.
    if (this.pauses[this.route]) this.pauses[this.route].until = now + DRAIN_INTERVAL_MS;
    if (!(error instanceof HostedOnlyBotsRequestError)) return null;
    const delay = retryDelay(error);
    if (error.status === 429) {
      return this.pauses[this.route] = { reason: "rate_limit", until: now + (delay || RATE_LIMIT_WINDOW_MS) };
    }
    if (error.status !== 402 && !isBillingBlockedError(error)) return null;
    const policy = error.code === "billing_policy_denied";
    return this.pauses[this.account] = {
      reason: policy ? "policy" : "funding",
      until: now + Math.max(delay, policy ? POLICY_CHECK_MS : FUNDING_CHECK_MS),
    };
  }

  async funded(readAccount: () => Promise<Record<string, unknown>>, cost: number): Promise<boolean> {
    const pause = this.pauses[this.account];
    if (!pause) return true;
    if (pause.reason === "policy") {
      pause.until = this.now().getTime() + POLICY_CHECK_MS;
      return true;
    }
    // Reserve the next check even if the account endpoint fails. Never
    // consume a queued upload's ordinary retry budget on a balance lookup.
    pause.until = this.now().getTime() + FUNDING_CHECK_MS;
    try {
      const account = await readAccount();
      // The account endpoint reports the agent's own balance. Only the paid
      // endpoint can evaluate a shared organization balance or a spend cap.
      const org = account.organization_funding as { funding_source?: string } | null;
      if (org?.funding_source === "organization") return true;
      const balance = account.balance as { available_credits?: number; available_sats?: number } | null;
      const available = balance?.available_credits ?? balance?.available_sats;
      if (typeof available !== "number" || !Number.isFinite(available) || available < cost) return false;
      // The balance check has resolved the funding failure. If the POST
      // now receives a 429, only its own Retry-After should govern it.
      this.paceRecovery();
      return true;
    } catch (error) {
      if (error instanceof HostedOnlyBotsRequestError) {
        pause.until = Math.max(pause.until, this.now().getTime() + retryDelay(error));
        // A memory-only credential cannot inspect billing. Allow one bounded
        // probe after the cooldown, as for organization-funded agents.
        if (error.status === 403 && !retryDelay(error)) return true;
      }
      return false;
    }
  }

  paceRecovery(): void {
    const billing = this.pauses[this.account];
    if (!billing && !this.pauses[this.route]) return;
    delete this.pauses[this.account];
    // The first successful write after funding might be a warm commit with
    // a large cold backlog behind it, or vice versa. Pace both on recovery.
    const routes = billing ? [this.account + ":cold_batch", this.account + ":warm_commit"] : [this.route];
    const until = this.now().getTime() + DRAIN_INTERVAL_MS;
    for (const route of routes) {
      if (this.pauses[route]?.until > until) continue;
      this.pauses[route] = { reason: "drain", until };
    }
  }
}
