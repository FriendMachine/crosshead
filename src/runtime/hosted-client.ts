import { ENCRYPTED_HOT_SYNC, decryptMemory, encryptMemory, signEncryptionChoice, type EncryptedSnapshot } from "./hot-sync-encryption";
import { openInboxRow, openMail, openMailPage, outcomeContent, sealMail, type OpenMail } from "./sealed-mail";
import type { MailPage } from "./mail-cache";
import { archivePackId } from "./archive-recall";
import type { UsageSnapshot } from "../protocol/token-usage";
import type { HotSyncSnapshot, HotSyncEnvelope } from "../protocol/hot-sync";
import { verifyHotSync } from "./hot-sync-signing";
import { hotSyncCounter, hotSyncName, hotSyncEtag, HOT_SYNC_PROTOCOL_VERSION } from "../protocol/hot-sync";
import { RECALL_TIMEOUT_MS } from "./continuity-recall";
import { createHash, randomUUID } from "crypto";
import { schnorr } from "@noble/curves/secp256k1";
import { nip19 } from "nostr-tools";
import type { ContinuityClaim, ContinuityClaimEvidence } from "../protocol/continuity-claims";
import type {
  ContinuityClaimCreateInput,
  ContinuityClaimEvidenceCreateInput,
  ContinuityClaimListFilters,
  ContinuityClaimVerificationResult,
} from "../protocol/continuity-claims";
import { L402_IDEMPOTENCY_HEADER } from "../protocol/hosted-api";
import { SHARED_HOT_SCOPE } from "../protocol/memory";

export type HostedSession = {
  npub?: string;
  audience?: string;
  sessionToken: string;
  expiresAt: string;
  scopes: string[];
};

export type HostedContextPackRequest = Record<string, unknown>;
export type HostedContextReflectRequest = Record<string, unknown>;
export type HostedInboxStateQuery = {
  statuses?: string[];
  priorities?: string[];
  contextId?: string;
  messageType?: string;
  unreadOnly?: boolean;
  includeTerminal?: boolean;
  limit?: number;
};

export type HostedObligationsQuery = {
  statuses?: string[];
  includeTerminal?: boolean;
  limit?: number;
};

export type HostedBillingCheckoutRequest = {
  credit_units: number;
  success_url?: string;
  cancel_url?: string;
};

export type HostedBillingInvoiceListFilters = {
  status?: string;
  created_after?: string;
  created_before?: string;
  paid_after?: string;
  paid_before?: string;
  limit?: number;
};

export type HostedPublicDiscoveryQuery = {
  eventTypes?: string[];
  authors?: string[];
  primaryId?: string;
  eventId?: string;
  capabilityId?: string;
  offerId?: string;
  taskRef?: string;
  agentId?: string;
  status?: string;
  since?: number;
  until?: number;
  latestOnly?: boolean;
  includeRaw?: boolean;
  limit?: number;
};

const parseBase64Url = (input: string): Uint8Array | null => {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  try {
    const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
    const buffer = Buffer.from(normalized, "base64");
    const canonical = buffer.toString("base64url");
    return buffer.length > 0 && canonical === input.replace(/=+$/, "") ? new Uint8Array(buffer) : null;
  } catch {
    return null;
  }
};

const AUTH_CHALLENGE_VERSION = "crosshead_auth_v1";
const AUTH_CHALLENGE_PURPOSE = "crosshead_hosted_auth";
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_JSON_RESPONSE_BYTES = 4 * 1024 * 1024;

const decodeAuthChallenge = (input: {
  challenge: string;
  responseExpiresAt: string;
  expectedNpub: string;
  expectedAudience: string;
  now?: number;
}): Uint8Array => {
  const bytes = parseBase64Url(input.challenge);
  if (!bytes || bytes.byteLength > 4096) throw new Error("Hosted auth challenge must be bounded base64url JSON");
  let value: unknown;
  try { value = JSON.parse(Buffer.from(bytes).toString("utf8")); }
  catch { throw new Error("Hosted auth challenge must contain JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Hosted auth challenge must be an object");
  const challenge = value as Record<string, unknown>;
  const issuedAt = typeof challenge.issued_at === "string" ? Date.parse(challenge.issued_at) : NaN;
  const expiresAt = typeof challenge.expires_at === "string" ? Date.parse(challenge.expires_at) : NaN;
  const responseExpiresAt = Date.parse(input.responseExpiresAt);
  const now = input.now ?? Date.now();
  if (challenge.version !== AUTH_CHALLENGE_VERSION || challenge.purpose !== AUTH_CHALLENGE_PURPOSE) {
    throw new Error("Hosted auth challenge has an unsupported version or purpose");
  }
  if (challenge.audience !== input.expectedAudience || challenge.npub !== input.expectedNpub) {
    throw new Error("Hosted auth challenge is not bound to this origin and identity");
  }
  if (typeof challenge.nonce !== "string" || !/^[A-Za-z0-9_-]{22,128}$/.test(challenge.nonce)) {
    throw new Error("Hosted auth challenge nonce is invalid");
  }
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || !Number.isFinite(responseExpiresAt) ||
      expiresAt !== responseExpiresAt || issuedAt > now + 30_000 || issuedAt < now - 5 * 60_000 ||
      expiresAt <= now || expiresAt - issuedAt > 5 * 60_000 || expiresAt <= issuedAt) {
    throw new Error("Hosted auth challenge timestamps are invalid");
  }
  return bytes;
};

const decodeNsec = (nsec: string): Uint8Array => {
  try {
    const decoded = nip19.decode(nsec);
    if (decoded.type === "nsec") return decoded.data;
  } catch { /* Never echo key material in a decoder error. */ }
  throw new Error("Invalid profile key. Restore the original profile secret from a trusted backup.");
};

const decodeNpub = (npub: string): Uint8Array => {
  const decoded = nip19.decode(npub);
  if (decoded.type !== "npub") {
    throw new Error("npub must be a valid NIP-19 public key");
  }
  return new Uint8Array(Buffer.from(decoded.data, "hex"));
};

export const hostedSessionMatches = (session: HostedSession | null | undefined, npub: string, audience: string): boolean =>
  session?.npub === npub && session.audience === audience;

export const normalizeApiBase = (apiBase: string): { serviceBaseUrl: string; apiBaseUrl: string } => {
  const parsed = new URL(apiBase);
  const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  if (parsed.username || parsed.password || parsed.search || parsed.hash ||
      (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback))) {
    throw new Error("Hosted API base must use HTTPS; HTTP is allowed only for an exact loopback host");
  }
  const origin = parsed.origin;
  const path = parsed.pathname.replace(/\/+$/, "");
  if (path === "" || path === "/") {
    return {
      serviceBaseUrl: origin,
      apiBaseUrl: `${origin}/v1`,
    };
  }
  if (path.endsWith("/v1")) {
    const servicePath = path.slice(0, -3);
    return {
      serviceBaseUrl: `${origin}${servicePath}`,
      apiBaseUrl: `${origin}${path}`,
    };
  }
  return {
    serviceBaseUrl: `${origin}${path}`,
    apiBaseUrl: `${origin}${path}/v1`,
  };
};

// Deterministic JSON used to derive idempotency keys. Object keys are sorted so that
// re-serializing the same logical payload (e.g. a queue item replayed on retry) always
// produces the same string, which keeps the server-side idempotency dedupe stable.
const canonicalJson = (value: unknown): string => {
  const seen = new WeakSet<object>();
  const normalize = (input: unknown): unknown => {
    if (input === null || typeof input !== "object") {
      return input;
    }
    if (seen.has(input as object)) {
      return null;
    }
    seen.add(input as object);
    if (Array.isArray(input)) {
      return input.map(normalize);
    }
    const source = input as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      normalized[key] = normalize(source[key]);
    }
    return normalized;
  };
  return JSON.stringify(normalize(value) ?? null);
};

// Builds a value matching L402_IDEMPOTENCY_KEY_PATTERN (/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/).
// Deterministic per (operation, payload): retries of the same logical operation reuse the key
// (so the hosted ledger charges once), while distinct payloads get distinct keys.
const buildIdempotencyKey = (operationId: string, body: unknown): string => {
  const digest = createHash("sha256").update(canonicalJson(body)).digest("hex").slice(0, 48);
  return `${operationId}-${digest}`;
};

function retryAfterMs(header: string | null): number {
  if (!header) return 0;
  const seconds = Number(header);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) && delay > 0 ? delay : 0;
}

const readBoundedJson = async <T>(response: Response, maxBytes = MAX_JSON_RESPONSE_BYTES): Promise<T> => {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error("Hosted API response exceeds the size limit");
  if (!response.body) throw new Error("Hosted API returned an empty response");
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    total += chunk.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error("Hosted API response exceeds the size limit");
    }
    chunks.push(Buffer.from(chunk.value));
  }
  try { return JSON.parse(Buffer.concat(chunks, total).toString("utf8")) as T; }
  catch { throw new Error("Hosted API returned invalid JSON"); }
};

const SIGNED_MEMORY_VERSION = "crosshead_signed_memory_v1";
type SignedMemoryEnvelope = {
  version: typeof SIGNED_MEMORY_VERSION;
  scope: string | null;
  content: string;
  signedBy: string;
  createdAt: string;
  signature: string;
};

export type AccountLinkRequest = {
  request_id: string;
  user_code: string;
  poll_secret: string;
  verification_url: string;
  verification_url_base: string;
  expires_at: string;
  interval_seconds: number;
};

export type AccountLinkAgentResult = {
  npub: string;
  agent_id: string | null;
  linked: boolean;
  organization: "attached" | "already_member" | "skipped" | "failed" | null;
  funding_source: "agent" | "organization" | null;
  error: string | null;
};

export type AccountLinkStatus = {
  request_id: string;
  status: "pending" | "approved" | "denied" | "expired";
  expires_at: string;
  account: { display_name?: string | null; email?: string | null } | null;
  organization: { id: string; name: string } | null;
  agents: AccountLinkAgentResult[];
};

export class HostedOnlyBotsRequestError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly details: unknown;
  readonly retryAfterMs: number;

  constructor(input: { message: string; status: number; code?: string | null; details?: unknown; retryAfterMs?: number }) {
    super(input.message);
    this.name = "HostedOnlyBotsRequestError";
    this.status = input.status;
    this.code = input.code ?? null;
    this.details = input.details;
    this.retryAfterMs = input.retryAfterMs ?? 0;
  }
}

export type FetchCause = { code: string | null; message: string };
export const fetchCauses = (error: unknown, depth = 0): FetchCause[] => {
	if (!error || typeof error !== "object" || depth > 4) return [];
	const record = error as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
	return [
		{ code: typeof record.code === "string" ? record.code : null, message: typeof record.message === "string" ? record.message : "" },
		...fetchCauses(record.cause, depth + 1),
		...(Array.isArray(record.errors) ? record.errors.flatMap((entry) => fetchCauses(entry, depth + 1)) : []),
	];
};
// An egress proxy that refuses the tunnel (a sandbox allowlist, a corporate proxy) is the network
// saying "not from here", the same as a refused connection.
export const PROXY_REFUSAL = /Proxy response \((\d{3})\) !== 200 when HTTP Tunneling/;

const FETCH_CODE_LABELS: Record<string, string> = {
	ENOTFOUND: "host name not found",
	EAI_AGAIN: "DNS lookup unavailable",
	EAI_FAIL: "DNS lookup failed",
	ECONNREFUSED: "connection refused",
	ECONNRESET: "connection reset",
	ETIMEDOUT: "connection timed out",
	UND_ERR_CONNECT_TIMEOUT: "connection timed out",
	ENETUNREACH: "network unreachable",
	EHOSTUNREACH: "host unreachable",
	EPERM: "connection not permitted",
	EACCES: "connection not permitted",
	UND_ERR_SOCKET: "connection closed by the other side",
};
// Fixed strings that undici itself produces; anything else may carry text from the other end.
const FIXED_FETCH_MESSAGES = new Set(["unexpected redirect", "bad port"]);
const SAFE_FETCH_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;

/**
 * A one-line, locally safe description of why a fetch failed. Only error codes, undici's own
 * fixed messages and a proxy's status are used: free-text cause messages can carry text chosen by
 * the remote end (for example the names in a mismatched TLS certificate).
 */
export const describeFetchFailure = (error: unknown): string => {
	if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "timed out";
	const causes = error instanceof Error ? fetchCauses(error.cause) : [];
	const proxy = causes.map((cause) => PROXY_REFUSAL.exec(cause.message)).find(Boolean);
	if (proxy) return `proxy answered HTTP ${proxy[1]}`;
	const code = causes.map((cause) => cause.code).filter((value): value is string => Boolean(value && SAFE_FETCH_CODE.test(value))).at(-1);
	if (code) return FETCH_CODE_LABELS[code] ? `${FETCH_CODE_LABELS[code]} (${code})` : code;
	const fixed = causes.map((cause) => cause.message.trim()).find((message) => FIXED_FETCH_MESSAGES.has(message));
	return fixed ?? "network request failed";
};

/**
 * Classify a failed hosted request for local diagnostics without copying its
 * message, URL, headers or body: a timeout, an HTTP status/code, or an error name.
 */
const SAFE_FAILURE_LABEL = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const safeFailureLabel = (value: string | null): string | null => (value !== null && SAFE_FAILURE_LABEL.test(value) ? value : null);

export const describeHostedFailure = (error: unknown): Record<string, string | number | null> => {
  // The server chooses `code`; validate it like an error name so it cannot carry message text.
  if (error instanceof HostedOnlyBotsRequestError) return { errorClass: "http", status: error.status, code: safeFailureLabel(error.code) };
  const name = error instanceof Error ? error.name : typeof error;
  if (name === "TimeoutError") return { errorClass: "timeout" };
  if (name === "AbortError") return { errorClass: "aborted" };
  return { errorClass: safeFailureLabel(name) ?? "unknown" };
};

/**
 * Warning for a bounded recall that fell back to free hot memory. Only a timeout, abort,
 * network failure or unconfirmed server error leaves open whether the paid request settled.
 */
export const describeBoundedRecallFallback = (error: unknown): string => {
  const prefix = "Saved-context retrieval unavailable; continuing with free hot memory.";
  if (error instanceof HostedOnlyBotsRequestError) {
    const details = error.details && typeof error.details === "object" ? (error.details as Record<string, unknown>) : null;
    if (error.code === "paid_operation_commit_unknown") {
      return `${prefix} The payment outcome is unknown; retry only with the same idempotency key to resolve it without a duplicate charge.`;
    }
    if (error.code === "recall_deadline_exceeded" && details?.charged_sats === 0) {
      return `${prefix} The server missed its response budget (HTTP ${error.status}) and charged nothing; a retry is safe.`;
    }
    if (details?.charged_sats === 0) return `${prefix} The server could not deliver the request (HTTP ${error.status}) and charged nothing; a retry is safe.`;
    if (error.status < 500) return `${prefix} The server rejected the request (HTTP ${error.status}).`;
  }
  return `${prefix} A timed-out or failed paid request may still settle; inspect billing before retrying.`;
};

const extractHostedError = (data: unknown): { message: string | null; code: string | null; details: unknown } => {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { message: null, code: null, details: undefined };
  }
  const error = (data as { error?: unknown }).error;
  if (!error || typeof error !== "object" || Array.isArray(error)) {
    return { message: null, code: null, details: undefined };
  }
  const candidate = error as { message?: unknown; code?: unknown; details?: unknown };
  return {
    message: typeof candidate.message === "string" ? candidate.message : null,
    code: typeof candidate.code === "string" ? candidate.code : null,
    details: candidate.details,
  };
};

/** The 404 code the server uses for an npub with no published profile (unknown and unpublished look the same). */
export const PROFILE_NOT_FOUND_CODE = "profile_not_found";

/**
 * Reads an agent's public profile. Needs no key or session, so anyone can check a profile. Throws
 * HostedOnlyBotsRequestError on any status but 200; a 404 whose code is not PROFILE_NOT_FOUND_CODE means the server
 * has no profile routes.
 */
export const fetchPublicAgentProfile = async (apiBase: string, npub: string): Promise<Record<string, unknown>> => {
  const { apiBaseUrl } = normalizeApiBase(apiBase);
  const response = await fetch(`${apiBaseUrl}/public/agents/${encodeURIComponent(npub)}`, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS),
  });
  let data: unknown;
  try {
    data = await readBoundedJson<unknown>(response);
  } catch (error) {
    if (response.status === 200) throw error;
    data = undefined;
  }
  if (response.status !== 200) {
    const error = extractHostedError(data);
    throw new HostedOnlyBotsRequestError({ status: response.status, code: error.code, details: error.details, message: error.message ?? `Hosted API request failed with ${response.status}` });
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Hosted API returned a profile that is not a JSON object");
  return data as Record<string, unknown>;
};

export class HostedOnlyBotsClient {
  readonly serviceBaseUrl: string;
  readonly apiBaseUrl: string;
  private readonly privateKey: Uint8Array;

  constructor(
    private readonly config: {
      apiBase: string;
      npub: string;
      nsec: string;
      session?: HostedSession | null;
      encryptedHotSync?: () => boolean;
      beforeColdIngest?: () => void;
      beforeWarmCommit?: () => void;
    }
  ) {
    const normalized = normalizeApiBase(config.apiBase);
    this.serviceBaseUrl = normalized.serviceBaseUrl;
    this.apiBaseUrl = normalized.apiBaseUrl;
    this.privateKey = decodeNsec(config.nsec);
    if (!Buffer.from(schnorr.getPublicKey(this.privateKey)).equals(Buffer.from(decodeNpub(config.npub)))) {
      throw new Error("nsec does not match npub. Restore the original profile secret from a trusted backup.");
    }
  }

  session(): HostedSession | null {
    return this.config.session ?? null;
  }

  setSession(session: HostedSession | null): void {
    this.config.session = session;
  }

  private memorySignaturePayload(envelope: Omit<SignedMemoryEnvelope, "signature">): string {
    return `crosshead-memory-v1\n${canonicalJson(envelope)}`;
  }

  private async signMemory(content: string, scope?: string): Promise<string> {
    const unsigned: Omit<SignedMemoryEnvelope, "signature"> = {
      version: SIGNED_MEMORY_VERSION,
      scope: scope ?? SHARED_HOT_SCOPE,
      content,
      signedBy: this.config.npub,
      createdAt: new Date().toISOString(),
    };
    const signature = Buffer.from(
      await schnorr.sign(new TextEncoder().encode(this.memorySignaturePayload(unsigned)), this.privateKey)
    ).toString("hex");
    return JSON.stringify({ ...unsigned, signature } satisfies SignedMemoryEnvelope);
  }

  private async verifyMemory(content: unknown, expectedScope?: string): Promise<{ content: string; signedAt: string } | null> {
    if (typeof content !== "string" || content.length > MAX_JSON_RESPONSE_BYTES) return null;
    let value: unknown;
    try { value = JSON.parse(content); } catch { return null; }
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const envelope = value as Partial<SignedMemoryEnvelope>;
    const resolvedScope = expectedScope ?? SHARED_HOT_SCOPE;
    const validScope = envelope.scope === resolvedScope ||
      (resolvedScope === SHARED_HOT_SCOPE && envelope.scope === null);
    if (envelope.version !== SIGNED_MEMORY_VERSION || envelope.signedBy !== this.config.npub ||
		!validScope || (envelope.scope !== null && typeof envelope.scope !== "string") || typeof envelope.content !== "string" ||
		typeof envelope.createdAt !== "string" || !Number.isFinite(Date.parse(envelope.createdAt)) ||
		typeof envelope.signature !== "string" || !/^[0-9a-f]{128}$/i.test(envelope.signature)) return null;
    const decoded = nip19.decode(envelope.signedBy);
    if (decoded.type !== "npub") return null;
    const unsigned: Omit<SignedMemoryEnvelope, "signature"> = {
      version: SIGNED_MEMORY_VERSION,
      scope: envelope.scope,
      content: envelope.content,
      signedBy: envelope.signedBy,
      createdAt: envelope.createdAt,
    };
    const valid = await schnorr.verify(
      envelope.signature,
      new TextEncoder().encode(this.memorySignaturePayload(unsigned)),
      decoded.data
    );
    return valid ? { content: envelope.content, signedAt: envelope.createdAt } : null;
  }

  private async verifiedHotMemoryResponse(
    data: Record<string, unknown>, expectedScope?: string
  ): Promise<Record<string, unknown>> {
    if (Array.isArray(data.scopes)) {
      const scopes: Record<string, unknown>[] = [];
      for (const raw of data.scopes) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
		const entry = raw as Record<string, unknown>;
		const scope = typeof entry.scope === "string" ? entry.scope : undefined;
		const verified = await this.verifyMemory(entry.content, scope);
		if (verified !== null) scopes.push({ ...entry, content: verified.content, signed_at: verified.signedAt, integrity: "verified" });
      }
      return { ...data, scopes, integrity: "verified-client-signatures" };
    }
    const verified = await this.verifyMemory(data.content, expectedScope);
    return verified === null
      ? { ...data, content: "", integrity: "rejected-unverified" }
      : { ...data, content: verified.content, signed_at: verified.signedAt, integrity: "verified" };
  }

  // Header bag for L402 paid operations. The hosted API rejects paid POSTs without a valid
  // idempotency key; callers may pass an explicit key (e.g. a stable queue-item id) or let it
  // be derived deterministically from the request body.
  private paidHeaders(operationId: string, body: unknown, idempotencyKey?: string): Record<string, string> {
    // A new retrieval or dream run must see current state; explicit retry keys still replay.
    if (idempotencyKey == null && ["memory_search_v1", "context_pack_v1", "context_dream_run_v1"].includes(operationId)) {
      return { [L402_IDEMPOTENCY_HEADER]: `${operationId}-${randomUUID()}` };
    }
    return {
      [L402_IDEMPOTENCY_HEADER]: idempotencyKey ?? buildIdempotencyKey(operationId, body),
    };
  }

  private async request<T>(
    path: string,
    options: {
      method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      body?: unknown;
      auth?: boolean;
      expectedStatuses?: number[];
      useServiceBase?: boolean;
      headers?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {}
  ): Promise<{ status: number; data: T }> {
    const url = `${options.useServiceBase ? this.serviceBaseUrl : this.apiBaseUrl}${path}`;
    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (options.auth) {
      const session = this.config.session;
      if (!session) {
        throw new Error("Hosted session is missing");
      }
      headers.authorization = `Bearer ${session.sessionToken}`;
    }
    Object.assign(headers, options.headers ?? {});

    const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    const response = await fetch(url, {
      method: options.method ?? "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: "error",
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
    const expected = options.expectedStatuses ?? [200];
    if (!expected.includes(response.status)) {
      // A proxy can throttle a request with an empty or non-JSON response.
      // Preserve the status and Retry-After even without structured details.
      const error = extractHostedError(await readBoundedJson(response).catch(() => null));
      throw new HostedOnlyBotsRequestError({
				status: response.status,
				retryAfterMs: retryAfterMs(response.headers.get("retry-after")),
				code: error.code,
				details: error.details,
				message: error.message ?? `Hosted API request failed with ${response.status}`,
      });
    }
    const data = response.status === 304 ? undefined as T : await readBoundedJson<T>(response);
    return { status: response.status, data };
  }

  async putTokenUsage(snapshot: UsageSnapshot, signal?: AbortSignal): Promise<{ stored: boolean }> {
    return (await this.request<{ stored: boolean }>("/usage/snapshot", {
      method: "PUT", auth: true, timeoutMs: 5000, body: snapshot, signal,
    })).data;
  }

  async ping(): Promise<boolean> {
    try {
      const response = await fetch(`${this.serviceBaseUrl}/health`, {
		redirect: "error",
		signal: AbortSignal.timeout(5_000),
      });
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  }

  async authenticate(signal?: AbortSignal): Promise<HostedSession> {
    const challenge = await this.request<{ challenge: string; expires_at: string }>("/auth/challenge", {
      method: "POST",
      body: { npub: this.config.npub },
      signal,
    });
    const challengeBytes = decodeAuthChallenge({
      challenge: challenge.data.challenge,
      responseExpiresAt: challenge.data.expires_at,
      expectedNpub: this.config.npub,
      expectedAudience: this.serviceBaseUrl,
    });
    const signature = Buffer.from(await schnorr.sign(challengeBytes, this.privateKey)).toString(
      "hex"
    );
    const verify = await this.request<{ session_token: string; expires_at: string; scopes: string[] }>("/auth/verify", {
      method: "POST",
      signal,
      body: {
        npub: this.config.npub,
        challenge: challenge.data.challenge,
        signature,
      },
    });
    const session = {
      npub: this.config.npub,
      audience: this.serviceBaseUrl,
      sessionToken: verify.data.session_token,
      expiresAt: verify.data.expires_at,
      scopes: verify.data.scopes,
    } satisfies HostedSession;
    this.config.session = session;
    return session;
  }

  async ensureSession(signal?: AbortSignal): Promise<HostedSession> {
    const current = this.config.session;
    if (current) {
      const expiry = new Date(current.expiresAt);
      if (!Number.isNaN(expiry.getTime()) && expiry.getTime() > Date.now() + 1_000) {
        return current;
      }
    }
    return this.authenticate(signal);
  }

  private async requestContextPack(body: HostedContextPackRequest, idempotencyKey?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    await this.ensureSession(signal);
    const response = await this.request<Record<string, unknown>>("/context/pack", {
      method: "POST",
      body,
      auth: true,
      signal,
      headers: this.paidHeaders("context_pack_v1", body, idempotencyKey),
      timeoutMs: body.recallPolicy === "bounded" ? RECALL_TIMEOUT_MS : undefined,
    });
    return response.data;
  }

  async prepareContextPack(body: HostedContextPackRequest, idempotencyKey?: string): Promise<Record<string, unknown>> {
    const packId = archivePackId((await this.requestContextPack(body, idempotencyKey)).packId);
    return { ...(packId ? { packId } : {}), contextText: "", fragments: [] };
  }

  /** The caller must verify all archive sources against a local approval before rendering them. */
  async requestArchiveRecall(body: HostedContextPackRequest, idempotencyKey?: string): Promise<Record<string, unknown>> {
    return this.requestContextPack({ ...body, recallPolicy: "bounded" }, idempotencyKey, AbortSignal.timeout(RECALL_TIMEOUT_MS));
  }

  async inspectContextPack(packId: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>(`/context/packs/${encodeURIComponent(packId)}`, {
      method: "GET",
      auth: true,
    });
    return response.data;
  }

  async inspectContinuityJudgment(): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/context/judgment", {
      method: "GET",
      auth: true,
    });
    return response.data;
  }

  async inspectContinuity(): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/context/continuity", {
      method: "GET",
      auth: true,
    });
    return response.data;
  }

  async getBillingPricing(): Promise<Record<string, unknown>> {
    const response = await this.request<Record<string, unknown>>("/billing/pricing", {
      method: "GET",
    });
    return response.data;
  }

  async getBillingAccount(): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/billing/account", {
      method: "GET",
      auth: true,
    });
    return response.data;
  }

  async team(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const signal = AbortSignal.timeout(15_000);
    await this.ensureSession(signal);
    return (await this.request<Record<string, unknown>>("/team", { method: "POST", auth: true, body, signal })).data;
  }

  /** Attaches this agent to an organization with a join code from the Crosshead console. */
  async joinOrganization(body: { code: string; agent_id?: string }): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/organizations/join", {
      method: "POST",
      body,
      auth: true,
      expectedStatuses: [200, 201],
    });
    return response.data;
  }

  /** Starts a console approval request that links this agent to a person's account. */
  async createAccountLinkRequest(body: { client_label?: string; agent_id?: string; display_name?: string }): Promise<AccountLinkRequest> {
    await this.ensureSession();
    const response = await this.request<AccountLinkRequest>("/account-links", {
      method: "POST",
      body,
      auth: true,
      expectedStatuses: [201],
    });
    return response.data;
  }

  /** Adds this agent, proven by its own session, to a request another local profile started. */
  async joinAccountLinkRequest(requestId: string, body: { poll_secret: string; agent_id?: string; display_name?: string }): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>(`/account-links/${encodeURIComponent(requestId)}/agents`, {
      method: "POST",
      body,
      auth: true,
    });
    return response.data;
  }

  /** Reads an account link request's decision. The poll secret is the credential. */
  async getAccountLinkStatus(requestId: string, pollSecret: string): Promise<AccountLinkStatus> {
    const response = await this.request<AccountLinkStatus>(`/account-links/${encodeURIComponent(requestId)}/status`, {
      method: "POST",
      body: { poll_secret: pollSecret },
    });
    return response.data;
  }

  async createBillingCheckout(body: HostedBillingCheckoutRequest): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/billing/stripe/checkout", {
      method: "POST",
      body,
      auth: true,
    });
    return response.data;
  }

  async createBillingDepositInvoice(amountSats: number): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/balance/deposit", {
      method: "POST",
      body: { amount_sats: amountSats },
      auth: true,
    });
    return response.data;
  }

  async listBillingInvoices(filters: HostedBillingInvoiceListFilters = {}): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const search = new URLSearchParams();
    if (typeof filters.status === "string") {
      search.set("status", filters.status);
    }
    if (typeof filters.created_after === "string") {
      search.set("created_after", filters.created_after);
    }
    if (typeof filters.created_before === "string") {
      search.set("created_before", filters.created_before);
    }
    if (typeof filters.paid_after === "string") {
      search.set("paid_after", filters.paid_after);
    }
    if (typeof filters.paid_before === "string") {
      search.set("paid_before", filters.paid_before);
    }
    if (typeof filters.limit === "number" && Number.isFinite(filters.limit)) {
      search.set("limit", String(Math.trunc(filters.limit)));
    }
    const suffix = search.size > 0 ? `?${search.toString()}` : "";
    const response = await this.request<Record<string, unknown>>(`/balance/invoices${suffix}`, {
      method: "GET",
      auth: true,
    });
    return response.data;
  }

  async getBillingInvoice(invoiceId: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>(`/balance/invoices/${encodeURIComponent(invoiceId)}`, {
      method: "GET",
      auth: true,
    });
    return response.data;
  }

  async getBillingInvoiceByPaymentHash(paymentHash: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>(
      `/balance/invoices/by-payment-hash/${encodeURIComponent(paymentHash)}`,
      { method: "GET", auth: true }
    );
    return response.data;
  }

  async listContinuityClaims(filters: ContinuityClaimListFilters = {}): Promise<ContinuityClaim[]> {
    await this.ensureSession();
    const search = new URLSearchParams();
    if (Array.isArray(filters.statuses) && filters.statuses.length > 0) {
      search.set("status", filters.statuses.join(","));
    }
    if (Array.isArray(filters.kinds) && filters.kinds.length > 0) {
      search.set("kind", filters.kinds.join(","));
    }
    if (typeof filters.unresolvedOnly === "boolean") {
      search.set("unresolved", String(filters.unresolvedOnly));
    }
    if (typeof filters.subjectType === "string") {
      search.set("subject_type", filters.subjectType);
    }
    if (typeof filters.subjectRef === "string") {
      search.set("subject_ref", filters.subjectRef);
    }
    if (typeof filters.evidenceKind === "string") {
      search.set("evidence_kind", filters.evidenceKind);
    }
    if (typeof filters.limit === "number" && Number.isFinite(filters.limit)) {
      search.set("limit", String(Math.trunc(filters.limit)));
    }
    const suffix = search.size > 0 ? `?${search.toString()}` : "";
    const response = await this.request<{ claims: ContinuityClaim[] }>(`/continuity/claims${suffix}`, {
      method: "GET",
      auth: true,
    });
    return response.data.claims;
  }

  async createContinuityClaim(input: ContinuityClaimCreateInput): Promise<ContinuityClaim> {
    await this.ensureSession();
    const response = await this.request<{ claim: ContinuityClaim }>("/continuity/claims", {
      method: "POST",
      body: input,
      auth: true,
      expectedStatuses: [201],
    });
    return response.data.claim;
  }

  async addContinuityClaimEvidence(input: ContinuityClaimEvidenceCreateInput): Promise<ContinuityClaimEvidence> {
    await this.ensureSession();
    const response = await this.request<{ evidence: ContinuityClaimEvidence }>(
      `/continuity/claims/${encodeURIComponent(input.claimId)}/evidence`,
      {
				method: "POST",
				body: input,
				auth: true,
				expectedStatuses: [201],
      }
    );
    return response.data.evidence;
  }

  async verifyContinuityClaim(claimId: string): Promise<ContinuityClaimVerificationResult> {
    await this.ensureSession();
    const response = await this.request<ContinuityClaimVerificationResult>(
      `/continuity/claims/${encodeURIComponent(claimId)}/verify`,
      {
				method: "POST",
				auth: true,
      }
    );
    return response.data;
  }

  async markContinuityClaimStale(claimId: string, staleAt?: Date): Promise<ContinuityClaim> {
    await this.ensureSession();
    const response = await this.request<{ claim: ContinuityClaim }>(
      `/continuity/claims/${encodeURIComponent(claimId)}/stale`,
      {
				method: "POST",
				body: staleAt ? { staleAt: staleAt.toISOString() } : {},
				auth: true,
      }
    );
    return response.data.claim;
  }

  async inspectDreams(query: { proposalId?: string; runId?: string; status?: string } = {}): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const search = new URLSearchParams();
    if (typeof query.proposalId === "string" && query.proposalId.length > 0) {
      search.set("proposalId", query.proposalId);
    }
    if (typeof query.runId === "string" && query.runId.length > 0) {
      search.set("runId", query.runId);
    }
    if (typeof query.status === "string" && query.status.length > 0) {
      search.set("status", query.status);
    }
    const suffix = search.size > 0 ? `?${search.toString()}` : "";
    const response = await this.request<Record<string, unknown>>(`/context/dreams${suffix}`, {
      method: "GET",
      auth: true,
    });
    return response.data;
  }

  async runDreamJob(body: Record<string, unknown>, idempotencyKey?: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/context/dreams/run", {
      method: "POST",
      body,
      auth: true,
      headers: this.paidHeaders("context_dream_run_v1", body, idempotencyKey),
    });
    return response.data;
  }

  async reviewDreamProposal(body: Record<string, unknown>, idempotencyKey?: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/context/dreams/review", {
      method: "POST",
      body,
      auth: true,
      headers: this.paidHeaders("context_dream_review_v1", body, idempotencyKey),
    });
    return response.data;
  }

  async reviewSelfModel(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/context/self-model/review", {
      method: "POST",
      body,
      auth: true,
    });
    return response.data;
  }

  async inspectInboxState(query: HostedInboxStateQuery = {}, decryptMail = false): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const search = new URLSearchParams();
    if (Array.isArray(query.statuses) && query.statuses.length > 0) {
      search.set("statuses", query.statuses.join(","));
    }
    if (Array.isArray(query.priorities) && query.priorities.length > 0) {
      search.set("priorities", query.priorities.join(","));
    }
    if (typeof query.contextId === "string" && query.contextId.length > 0) {
      search.set("context_id", query.contextId);
    }
    if (typeof query.messageType === "string" && query.messageType.length > 0) {
      search.set("message_type", query.messageType);
    }
    if (typeof query.unreadOnly === "boolean") {
      search.set("unread_only", String(query.unreadOnly));
    }
    if (typeof query.includeTerminal === "boolean") {
      search.set("include_terminal", String(query.includeTerminal));
    }
    if (typeof query.limit === "number" && Number.isFinite(query.limit) && query.limit > 0) {
      search.set("limit", String(Math.trunc(query.limit)));
    }
    const suffix = search.size > 0 ? `?${search.toString()}` : "";
    const response = await this.request<Record<string, unknown>>(`/messages/inbox/state${suffix}`, {
      method: "GET",
      auth: true,
    });
    // The background HUD needs only metadata. Decrypt on explicit inspection.
    if (decryptMail && Array.isArray(response.data.items)) {
      response.data.items = response.data.items.map(item => {
        try { return openInboxRow(this.privateKey, item); }
        catch { return { id:item?.id, protection:"unavailable", plaintext:"Cannot verify or decrypt this message" }; }
      });
    }
    return response.data;
  }

  async inspectObligations(query: HostedObligationsQuery = {}): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const search = new URLSearchParams();
    if (Array.isArray(query.statuses) && query.statuses.length > 0) {
      search.set("statuses", query.statuses.join(","));
    }
    if (typeof query.includeTerminal === "boolean") {
      search.set("include_terminal", String(query.includeTerminal));
    }
    if (typeof query.limit === "number" && Number.isFinite(query.limit) && query.limit > 0) {
      search.set("limit", String(Math.trunc(query.limit)));
    }
    const suffix = search.size > 0 ? `?${search.toString()}` : "";
    const response = await this.request<Record<string, unknown>>(`/obligations${suffix}`, {
      method: "GET",
      auth: true,
    });
    return response.data;
  }

  async evaluateEventRules(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/event-rules/evaluate", {
      method: "POST",
      body,
      auth: true,
    });
    return response.data;
  }

  async readPublicDiscoverySchema(): Promise<Record<string, unknown>> {
    const response = await this.request<Record<string, unknown>>("/public/discovery/schema", {
      method: "GET",
    });
    return response.data;
  }

  async inspectPublicDiscovery(query: HostedPublicDiscoveryQuery = {}): Promise<Record<string, unknown>> {
    const search = new URLSearchParams();
    if (Array.isArray(query.eventTypes) && query.eventTypes.length > 0) {
      search.set("event_type", query.eventTypes.join(","));
    }
    if (Array.isArray(query.authors) && query.authors.length > 0) {
      search.set("authors", query.authors.join(","));
    }
    if (typeof query.primaryId === "string" && query.primaryId.length > 0) {
      search.set("primary_id", query.primaryId);
    }
    if (typeof query.eventId === "string" && query.eventId.length > 0) {
      search.set("event_id", query.eventId);
    }
    if (typeof query.capabilityId === "string" && query.capabilityId.length > 0) {
      search.set("capability_id", query.capabilityId);
    }
    if (typeof query.offerId === "string" && query.offerId.length > 0) {
      search.set("offer_id", query.offerId);
    }
    if (typeof query.taskRef === "string" && query.taskRef.length > 0) {
      search.set("task_ref", query.taskRef);
    }
    if (typeof query.agentId === "string" && query.agentId.length > 0) {
      search.set("agent_id", query.agentId);
    }
    if (typeof query.status === "string" && query.status.length > 0) {
      search.set("status", query.status);
    }
    if (typeof query.since === "number" && Number.isFinite(query.since)) {
      search.set("since", String(Math.trunc(query.since)));
    }
    if (typeof query.until === "number" && Number.isFinite(query.until)) {
      search.set("until", String(Math.trunc(query.until)));
    }
    if (typeof query.latestOnly === "boolean") {
      search.set("latest_only", String(query.latestOnly));
    }
    if (typeof query.includeRaw === "boolean") {
      search.set("include_raw", String(query.includeRaw));
    }
    if (typeof query.limit === "number" && Number.isFinite(query.limit) && query.limit > 0) {
      search.set("limit", String(Math.trunc(query.limit)));
    }
    const suffix = search.size > 0 ? `?${search.toString()}` : "";
    const response = await this.request<Record<string, unknown>>(`/public/discovery/events${suffix}`, {
      method: "GET",
    });
    return response.data;
  }

  async publishRelayEvent(event: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/relay/publish", {
      method: "POST",
      body: { event },
      auth: true,
    });
    return response.data;
  }

  async fetchMailChanges(after: string, signal?: AbortSignal): Promise<MailPage> {
    await this.ensureSession(signal);
    const response = await this.request<MailPage>("/messages/mail/changes?mail_version=1&after=" + encodeURIComponent(after), { auth: true, signal });
    if (response.data.viewer !== this.config.npub) throw new Error("Invalid mail feed viewer");
    return openMailPage(this.privateKey, response.data);
  }

  private async lookupMail(body: Record<string, unknown>) {
    const eventId = body.messageEventId ?? body.message_event_id;
    const inboxId = body.inboxId ?? body.inbox_id;
    if (typeof eventId !== "string" && typeof inboxId !== "string") throw new Error("Missing parent message ID");
    if (eventId != null && (typeof eventId !== "string" || !/^[0-9a-f]{64}$/.test(eventId)))
      throw new Error("Invalid encrypted message event ID");
    if (inboxId != null && (typeof inboxId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(inboxId)))
      throw new Error("Invalid encrypted inbox ID");
    const query = typeof eventId === "string" ? "event_id=" + eventId : "inbox_id=" + encodeURIComponent(String(inboxId));
    const {data} = await this.request<{sealedMail:unknown;readable?:string;inboxId?:string;messageEventId?:string}>("/messages/mail/parent?" + query, {auth:true});
    if (!data.sealedMail && ((eventId != null && data.messageEventId !== eventId) || (inboxId != null && data.inboxId !== inboxId)))
      throw new Error("Wrong server-readable inbox item");
    return {data, eventId, inboxId};
  }

  private async mailParent(body: Record<string, unknown>): Promise<OpenMail> {
    const {data, eventId, inboxId} = await this.lookupMail(body);
    if (data.readable === "team") throw new Error("Use the team commands to manage service requests");
    if (data.readable === "collaboration")
      throw new Error("This collaboration item is server-readable. Use --allow-server-readable only to explicitly share a readable response.");
    if (!data.sealedMail) throw new Error("Legacy server-readable mail is read-only. Start a new conversation with a verified npub.");
    const parent = openMail(this.privateKey, data.sealedMail, typeof eventId === "string" ? eventId : undefined);
    if (inboxId != null && (typeof inboxId !== "string" ||
        inboxId.replaceAll("-", "") !== parent.event.id.slice(0,32))) throw new Error("Wrong encrypted inbox item");
    return parent;
  }

  async sendAgentMail(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const parent = body.parent_event_id == null ? undefined : await this.mailParent({messageEventId:body.parent_event_id});
    const action = body.mail_action;
    if (action !== "note" && action !== "assign" && action !== "reply") throw new Error("Invalid mail action");
    if (typeof body.request_id !== "string" || typeof body.plaintext !== "string") throw new Error("Missing request ID or text");
    const sealed = sealMail(this.privateKey, { action, parent, recipient:body.recipient_npub as string | undefined,
      requestId:body.request_id, content:{text:body.plaintext} });
    const {data} = await this.request<Record<string, unknown>>("/messages/mail", {
      method:"POST", auth:true, body:{sealed_mail:sealed},
    });
    // A lost response can return the original randomized ciphertext on retry.
    const receipt = openMail(this.privateKey, data.event);
    if (receipt.sender !== this.config.npub || JSON.stringify(receipt.event.tags) !== JSON.stringify(sealed.tags) ||
        receipt.content.text !== body.plaintext) throw new Error("Invalid signed mail receipt");
    const {contextId, taskRef, parentEventId} = receipt;
    return {...data, request_id:body.request_id, thread:{contextId, taskRef, parentEventId}};
  }

  /** Sends a chat or typed inbox message. The server signs the gift wrap with a delegated key. */
  async sendMessage(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/messages/send", {
      method: "POST",
      body: { signing_mode: "delegated_ephemeral", ...body },
      auth: true,
    });
    return response.data;
  }

  /** Stores an opaque blob readable only by the caller and the named recipients. */
  async uploadMessageAttachment(body: { recipient_npubs: string[]; content: string; media_type?: string }): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/messages/attachments", {
      method: "POST",
      body,
      auth: true,
      expectedStatuses: [200, 201],
    });
    return response.data;
  }

  async readMessageAttachment(attachmentId: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>(`/messages/attachments/${encodeURIComponent(attachmentId)}`, {
      method: "GET",
      auth: true,
    });
    return response.data;
  }

  /** Asks the server to verify a doubly signed deal chain and move the agreed credits. */
  async settleAgentDeal(body: { events: unknown[] }): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/deals/settle", {
      method: "POST",
      body,
      auth: true,
    });
    return response.data;
  }

  /** Founds an organization on behalf of this agent's linked human owner. */
  async createAgentOrganization(body: { display_name: string; agent_id: string; charter?: unknown }): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/organizations/agent-created", { method: "POST", body, auth: true, expectedStatuses: [200, 201] });
    return response.data;
  }

  /** Publishes (or replaces) this agent's public profile from a statement it signed. */
  async publishAgentProfile(statement: unknown): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/agents/profile", { method: "POST", body: { statement }, auth: true, expectedStatuses: [200, 201] });
    return response.data;
  }

  /** Removes this agent's public profile at once. Succeeds when nothing was published. */
  async unpublishAgentProfile(): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/agents/profile", { method: "DELETE", auth: true });
    return response.data;
  }

  /** Peer verification: the claim owner appoints an agent (by npub) to try to falsify its continuity claims. */
  async appointPeerVerifier(verifierNpub: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/continuity/peer-verifiers", { method: "POST", body: { verifier_npub: verifierNpub }, auth: true, expectedStatuses: [200, 201] });
    return response.data;
  }

  async listPeerVerifiers(): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/continuity/peer-verifiers", { method: "GET", auth: true });
    return response.data;
  }

  async revokePeerVerifier(verifierNpub: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/continuity/peer-verifiers/revoke", { method: "POST", body: { verifier_npub: verifierNpub }, auth: true });
    return response.data;
  }

  /**
   * One page of unresolved claims of owners whose appointment this agent accepted. Pass the previous page's
   * `next_cursor` for the next; a page can be empty and still have one.
   */
  async peerVerificationQueue(cursor?: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const path = cursor ? `/continuity/peer-verification/queue?${new URLSearchParams({ cursor }).toString()}` : "/continuity/peer-verification/queue";
    const response = await this.request<Record<string, unknown>>(path, { method: "GET", auth: true });
    return response.data;
  }

  /** Appointments waiting for this agent's answer: who invited it to verify their claims. */
  async listPeerInvitations(): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/continuity/peer-verification/invitations", { method: "GET", auth: true });
    return response.data;
  }

  /** Accepts an owner's appointment; only then does the owner's queue of claims become visible. */
  async acceptPeerInvitation(ownerNpub: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/continuity/peer-verification/invitations/accept", { method: "POST", body: { owner_npub: ownerNpub }, auth: true });
    return response.data;
  }

  /** Declines an owner's invitation, or resigns an appointment already accepted. */
  async declinePeerInvitation(ownerNpub: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/continuity/peer-verification/invitations/decline", { method: "POST", body: { owner_npub: ownerNpub }, auth: true });
    return response.data;
  }

  /** Submits a signed verdict, with the verifier's signed receipt for upheld or refuted verdicts. */
  async submitPeerVerdict(body: { verdict: unknown; receipt?: unknown }): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/continuity/peer-verification/verdicts", { method: "POST", body, auth: true, expectedStatuses: [200, 201] });
    return response.data;
  }

  /** Holds the agreed credits in escrow on the requester's paying account. */
  async holdAgentDeal(body: { events: unknown[] }): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/deals/hold", { method: "POST", body, auth: true });
    return response.data;
  }

  /** Records the provider's signed delivery with the server, so a hold cannot be refunded as undelivered. */
  async recordAgentDealDelivery(body: { events: unknown[] }): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/deals/delivery", { method: "POST", body, auth: true });
    return response.data;
  }

  /** Returns held credits to the requester when the provider withdrew or nothing was delivered in time. */
  async refundAgentDeal(body: { events: unknown[] }): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/deals/refund", { method: "POST", body, auth: true });
    return response.data;
  }

  async readAgentDealHold(dealId: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>(`/deals/holds/${encodeURIComponent(dealId)}`, { method: "GET", auth: true });
    return response.data;
  }

  async readAgentDealSettlement(dealId: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>(`/deals/settlements/${encodeURIComponent(dealId)}`, {
      method: "GET",
      auth: true,
    });
    return response.data;
  }

  async publishTrustReceipt(receipt: unknown): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/trust/receipts", {
      method: "POST",
      body: { receipt },
      auth: true,
      expectedStatuses: [200, 201],
    });
    return response.data;
  }

  /** `provenance` narrows to deal-settlement receipts or peer-verification receipts, so one kind cannot crowd out the other. */
  async listTrustReceipts(query: { subjectNpub: string; limit?: number; provenance?: "deal" | "peer" }): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const search = new URLSearchParams({ subject_npub: query.subjectNpub });
    if (query.provenance) search.set("provenance", query.provenance);
    if (typeof query.limit === "number" && query.limit > 0) search.set("limit", String(Math.trunc(query.limit)));
    const response = await this.request<Record<string, unknown>>(`/trust/receipts?${search.toString()}`, {
      method: "GET",
      auth: true,
    });
    return response.data;
  }

  async replayInboxItem(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (body.note !== undefined) throw new Error("Replay notes are no longer uploaded. Send an encrypted reply instead.");
    await this.ensureSession();
    const {data} = await this.request<Record<string, unknown>>("/messages/inbox/replay", {
      method:"POST", auth:true, body:{inbox_id:body.inboxId ?? body.inbox_id, message_event_id:body.messageEventId ?? body.message_event_id},
    });
    const item = openInboxRow(this.privateKey, data.item as Record<string, unknown>);
    const eventId = body.messageEventId ?? body.message_event_id, inboxId = body.inboxId ?? body.inbox_id;
    if ((eventId !== undefined && item.messageEventId !== eventId) || (inboxId !== undefined && item.id !== inboxId))
      throw new Error("Replayed mail does not match the requested message");
    return {...data, item, message:{plaintext:item.plaintext, messageType:item.messageType,
      inboxEvent:item.inboxEvent, collaborationContext:item.collaborationContext, protection:item.protection}};
  }

  private async respondToMail(body: Record<string, unknown>, endpoint: "ack" | "resolve") {
    await this.ensureSession();
    const action = endpoint === "ack" ? "ack" : body.resolution ?? body.status ?? body.outcome;
    if (action !== "ack" && action !== "completed" && action !== "failed" && action !== "rejected")
      throw new Error("Invalid mail resolution");
    if (body.allowServerReadable === true) {
      // Never negotiate a downgrade. The operator must explicitly select the
      // separate collaboration API, and its locator must identify a readable item.
      const {data} = await this.lookupMail(body);
      if (data.sealedMail || data.readable !== "collaboration")
        throw new Error("Only server-readable collaboration events support this option. Use team commands for service requests.");
      const {allowServerReadable, ...fields} = body;
      return (await this.request<Record<string, unknown>>("/messages/inbox/" + endpoint, {
        method:"POST", auth:true, body:fields,
      })).data;
    }
    const parent = await this.mailParent(body);
    const sealed = sealMail(this.privateKey, {action, parent, content:outcomeContent(action, body),
      requestId:endpoint + "_" + parent.event.id});
    const {data} = await this.request<Record<string, unknown>>("/messages/inbox/" + endpoint, {
      method:"POST", auth:true, body:{sealed_mail:sealed},
    });
    const item = openInboxRow(this.privateKey, data.item as Record<string, unknown>);
    const receipt = openMail(this.privateKey, data.event);
    if (item.messageEventId !== parent.event.id || item.protection !== "end_to_end" ||
        item.status !== (action === "ack" ? "acknowledged" : action) || item.returnPathLastEventId !== receipt.event.id ||
        receipt.sender !== this.config.npub ||
        JSON.stringify(receipt.event.tags) !== JSON.stringify(sealed.tags)) throw new Error("Invalid encrypted response receipt");
    const sent = parent.action === "assign";
    return {...data, item, return_path:{attempted:sent, delivered:sent, event_id:sent ? receipt.event.id : null, error:null}};
  }

  async acknowledgeInboxItem(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    // The separate deal transport marks a notification read and never returns a peer message.
    if (body.return_path === false) {
      await this.ensureSession();
      return (await this.request<Record<string, unknown>>("/messages/inbox/ack", {method:"POST", auth:true,
        body:{inbox_id:body.inbox_id ?? body.inboxId, message_event_id:body.message_event_id ?? body.messageEventId, return_path:false}})).data;
    }
    return this.respondToMail(body, "ack");
  }

  async resolveInboxItem(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.respondToMail(body, "resolve");
  }

  async reflectContextPack(body: HostedContextReflectRequest, idempotencyKey?: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/context/reflect", {
      method: "POST",
      body,
      auth: true,
      headers: this.paidHeaders("context_reflect_v1", body, idempotencyKey),
    });
    return response.data;
  }

  async createHandoff(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    void body;
    throw new Error("Hosted handoff creation is disabled: capsules must be signed and stored by the local runtime");
  }

  async verifyHandoff(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    void body;
    throw new Error("Hosted handoff verification is disabled: verify the exact capsule with the local runtime");
  }

  async inspectHandoff(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    void body;
    throw new Error("Hosted handoff inspection is disabled: inspect the verified capsule with the local runtime");
  }

  async readHandoff(handoffId: string): Promise<Record<string, unknown>> {
    void handoffId;
    throw new Error("Hosted handoff reads are disabled: read the signed record from the local runtime");
  }

  async acknowledgeHandoff(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    void body;
    throw new Error("Hosted handoff acknowledgements are disabled: update the local signed record");
  }

  async recordHandoffOutcome(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    void body;
    throw new Error("Hosted handoff outcomes are disabled: update the local signed record");
  }

  async searchMemory(body: Record<string, unknown>, idempotencyKey?: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/memory/search", {
      method: "POST",
      body,
      auth: true,
      headers: this.paidHeaders("memory_search_v1", body, idempotencyKey),
    });
    return response.data;
  }

  private encryptionRequired = false;
  private encryptedHotSync() {
    return this.encryptionRequired || this.config.encryptedHotSync?.() === true;
  }

  async hotSyncCapabilities() {
    await this.ensureSession();
    const {data} = await this.request<{version:number; enabled:boolean; encryption?:"available"|"required"; remaining?:number}>(
      "/memory/hot-sync/capabilities", {auth:true, timeoutMs:5000});
    if (data.encryption === "required") this.encryptionRequired = true;
    return data;
  }

  async requireEncryptedHotSync() {
    this.encryptionRequired = true;
    await this.ensureSession();
    const {data} = await this.request<{encryption:string; remaining:number}>("/memory/hot-sync/encryption", {
      method:"POST", auth:true, timeoutMs:5000,
      body:{protocol_version:ENCRYPTED_HOT_SYNC, signature:signEncryptionChoice(this.privateKey,this.config.npub)},
    });
    if (data.encryption !== "required" || !Number.isSafeInteger(data.remaining) || data.remaining < 0)
      throw new Error("Server did not confirm encrypted sync. Local work is preserved.");
    return data.remaining;
  }

  // Only this explicit migration path ever accepts the earlier readable signed format
  // on an encrypted profile. Each write rechecks the source revision under the server lock.
  async migrateHotSyncBatch(skip: number, quarantine: (row: HotSyncSnapshot) => boolean) {
    if (!this.encryptedHotSync()) throw new Error("Enable encrypted hot sync before migrating");
    await this.ensureSession();
    const {data} = await this.request<{remaining:number; rows:HotSyncSnapshot[]}>(
      "/memory/hot-sync/encryption?skip=" + skip, {auth:true, timeoutMs:10000});
    if (!Number.isSafeInteger(data.remaining) || data.remaining < skip || !Array.isArray(data.rows) ||
        data.rows.length === 0 || data.rows.length > Math.min(4,data.remaining - skip)) throw new Error("Invalid migration response");
    let remaining = data.remaining;
    for (const row of data.rows) {
      if (!hotSyncName(row.namespace) || !hotSyncName(row.scope) || !hotSyncCounter(row.epoch) ||
          !hotSyncCounter(row.revision) || !row.revision || row.content === undefined)
        throw new Error("Invalid migration boundary");
      let content = row.content;
      if (content !== null && !verifyHotSync(content, this.config.npub, row.namespace, row.scope, row.epoch)) {
        // Leave this row intact until the operator confirms its exact recovery ID.
        if (!quarantine(row)) continue;
        content = null;
      }
      await this.writeEncryptedHotSync(row,content,"migrate");
      remaining--;
    }
    return remaining;
  }

  async suggestProjectNames(names: Array<{workspace_id:string;name:string}>): Promise<void> {
    await this.ensureSession();
    if (this.encryptedHotSync()) return;
    await this.request("/memory/hot-sync/project-names", {method:"PUT",auth:true,timeoutMs:5000,body:{protocol_version:HOT_SYNC_PROTOCOL_VERSION,names}});
  }
  async readHotSync(namespace: string, scope: string, known?: HotSyncSnapshot): Promise<HotSyncSnapshot> {
    await this.ensureSession();
    const headers:Record<string,string> = {};
    if (known && known.revision > 0) headers["if-none-match"] = hotSyncEtag(this.config.npub,known);
    if (this.encryptedHotSync()) headers["x-crosshead-hot-sync"] = String(ENCRYPTED_HOT_SYNC);
    const response=await this.request<HotSyncSnapshot|EncryptedSnapshot>(
      `/memory/hot-sync?namespace=${encodeURIComponent(namespace)}&scope=${encodeURIComponent(scope)}`,
      {auth:true,timeoutMs:5000,expectedStatuses:[200,304],headers});
    if(response.status===304){if(!known)throw new Error("Unexpected unchanged hot-sync response");return known;}
    if (response.data.namespace !== namespace || response.data.scope !== scope)
      throw new Error("Unexpected hot-sync scope");
    if(this.encryptedHotSync()) return decryptMemory(this.privateKey,this.config.npub,response.data as EncryptedSnapshot);
    return response.data as HotSyncSnapshot;
  }
  private async writeEncryptedHotSync(base:HotSyncSnapshot, content:HotSyncEnvelope|null, operation:"write"|"reset"|"migrate") {
    const reset = operation === "reset";
    const next = {namespace:base.namespace,scope:base.scope,epoch:base.epoch+Number(reset),revision:base.revision+1};
    const box = encryptMemory(this.privateKey,this.config.npub,next,operation,content);
    const {data} = await this.request<EncryptedSnapshot>(reset ? "/memory/hot-sync/reset" : "/memory/hot-sync", {
      method:reset ? "POST" : "PUT",auth:true,timeoutMs:5000,
      body:{protocol_version:ENCRYPTED_HOT_SYNC,namespace:base.namespace,scope:base.scope,
        expected_epoch:base.epoch,expected_revision:base.revision,content:box},
    });
    if (data.content?.signature !== box.signature) throw new Error("Invalid encrypted memory receipt");
    return decryptMemory(this.privateKey,this.config.npub,data);
  }
  async writeHotSync(base: HotSyncSnapshot, content: HotSyncEnvelope): Promise<HotSyncSnapshot> {
    await this.ensureSession();
    if (this.encryptedHotSync()) return this.writeEncryptedHotSync(base,content,"write");
    return (await this.request<HotSyncSnapshot>("/memory/hot-sync", {method:"PUT",auth:true,timeoutMs:5000,body:{protocol_version:HOT_SYNC_PROTOCOL_VERSION,namespace:base.namespace,scope:base.scope,expected_epoch:base.epoch,expected_revision:base.revision,content}})).data;
  }
  async resetHotSync(base: HotSyncSnapshot): Promise<HotSyncSnapshot> {
    await this.ensureSession();
    if (this.encryptedHotSync()) return this.writeEncryptedHotSync(base,null,"reset");
    return (await this.request<HotSyncSnapshot>("/memory/hot-sync/reset", {method:"POST",auth:true,timeoutMs:5000,body:{protocol_version:HOT_SYNC_PROTOCOL_VERSION,namespace:base.namespace,scope:base.scope,expected_epoch:base.epoch,expected_revision:base.revision}})).data;
  }
  async listHotSync(namespace: string, cursor: string | null = null): Promise<{scopes: HotSyncSnapshot[];next_cursor:string|null}> {
    await this.ensureSession();
    return (await this.request<{scopes:HotSyncSnapshot[];next_cursor:string|null}>(`/memory/hot-sync/scopes?namespace=${encodeURIComponent(namespace)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, {auth:true,timeoutMs:5000})).data;
  }

  async readHotMemory(scope?: string, timeoutMs?: number): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const suffix = scope ? `?scope=${encodeURIComponent(scope)}` : "";
    const response = await this.request<Record<string, unknown>>(`/memory/hot${suffix}`, {
      timeoutMs,
      method: "GET",
      auth: true,
    });
    return await this.verifiedHotMemoryResponse(response.data, scope);
  }

  async writeHotMemory(content: string, scope?: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const signedContent = await this.signMemory(content, scope);
    if (this.encryptedHotSync()) throw new Error("Encrypted sync refuses legacy readable writes");
    const response = await this.request<Record<string, unknown>>("/memory/hot", {
      method: "PUT",
      body: scope ? { content: signedContent, scope } : { content: signedContent },
      auth: true,
      expectedStatuses: [200],
    });
    return response.data;
  }

  async createWarmMemory(body: Record<string, unknown>, idempotencyKey?: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    this.config.beforeWarmCommit?.();
    const response = await this.request<Record<string, unknown>>("/memory/warm", {
      method: "POST",
      body,
      auth: true,
      headers: this.paidHeaders("memory_warm_write_v1", body, idempotencyKey),
    });
    return response.data;
  }

  async listWarmMemory(filter: { type?: string; status?: string; includeSystemMemory?: boolean } = {}): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const search = new URLSearchParams();
    if (filter.type) {
      search.set("type", filter.type);
    }
    if (filter.status) {
      search.set("status", filter.status);
    }
    if (filter.includeSystemMemory) {
      search.set("include_system", "true");
    }
    const response = await this.request<Record<string, unknown>>(
      `/memory/warm${search.size > 0 ? `?${search.toString()}` : ""}`,
      {
      method: "GET",
      auth: true,
    });
    return response.data;
  }

  async evaluateWarmMemory(body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    await this.ensureSession();
    const response = await this.request<Record<string, unknown>>("/memory/warm/evaluate", {
      method: "POST",
      body,
      auth: true,
    });
    return response.data;
  }

  async ingestColdMemory(items: Record<string, unknown>[], idempotencyKey?: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    this.config.beforeColdIngest?.();
    const body = { items };
    const response = await this.request<Record<string, unknown>>("/memory/cold/ingest", {
      method: "POST",
      body,
      auth: true,
      headers: this.paidHeaders("memory_cold_ingest_v1", body, idempotencyKey),
    });
    return response.data;
  }

  async exportMemory(idempotencyKey?: string): Promise<Record<string, unknown>> {
    await this.ensureSession();
    // Export takes no request body, so default to a fresh per-call key rather than a
    // body-derived one (which would be constant and collapse every export into one charge).
    const response = await this.request<Record<string, unknown>>("/memory/export", {
      method: "POST",
      body: {},
      auth: true,
      headers: this.paidHeaders("memory_export_v1", { ts: Date.now(), nonce: randomUUID() }, idempotencyKey),
    });
    return response.data;
  }
}
