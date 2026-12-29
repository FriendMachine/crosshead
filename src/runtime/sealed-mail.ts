import { createHmac } from "node:crypto";
import { finalizeEvent, getPublicKey, nip19, nip44, verifyEvent, type Event } from "nostr-tools";
import type { MailPage } from "./mail-cache";

// A private Crosshead transport. These signed events never go on the public relay.
const MAIL_KIND = 21014;
const PROTOCOL = "crosshead-mail-v1";
const keys = ["p", "protocol", "action", "context", "task", "parent", "request", "binding"];
const id = /^[0-9a-f]{64}$/;
const actions = ["note", "assign", "reply", "ack", "completed", "failed", "rejected"] as const;
type Action = (typeof actions)[number];
type Content = {
  text: string;
  note?: string;
  artifactRefs?: string[];
  deliveredArtifactRefs?: string[];
  handoffRefs?: string[];
  outcomeRefs?: string[];
  resultSummary?: string;
  reason?: string;
  failureCode?: string;
  retryable?: boolean;
  priority?: string;
  actorRuntimeHost?: string;
};
export type OpenMail = {
  sender: string;
  recipient: string;
  action: Action;
  event: Event;
  content: Content;
  contextId: string;
  taskRef: string | null;
  parentEventId: string | null;
};

function publicKey(npub: string) {
  const key = nip19.decode(npub);
  if (key.type !== "npub" || nip19.npubEncode(key.data) !== npub)
    throw new Error("Expected a canonical recipient npub");
  return key.data;
}

function payloadText(value: unknown) {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 8192)
    throw new Error("Mail requires nonempty text up to 8192 UTF-8 bytes");
  return value;
}

function references(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string"))
    throw new Error("Invalid mail references");
  return value;
}

export function outcomeContent(action: Action, body: Record<string, unknown>): Content {
  const content: Content = { text: "" };
  for (const field of [
    "note",
    "resultSummary",
    "reason",
    "failureCode",
    "priority",
    "actorRuntimeHost",
  ] as const) {
    const value = body[field] ?? body[field.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase())];
    if (typeof value === "string") content[field] = value;
  }
  for (const field of ["artifactRefs", "deliveredArtifactRefs", "handoffRefs", "outcomeRefs"] as const)
    content[field] = references(body[field] ?? body[field.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase())]);
  if (typeof body.retryable === "boolean") content.retryable = body.retryable;
  if (action === "ack") content.text = content.note || "Acknowledged";
  else if (action === "completed") content.text = payloadText(content.resultSummary);
  else {
    if (action === "failed") {
      payloadText(content.failureCode);
      if (content.retryable === undefined) throw new Error("Failure requires --retryable true or false");
    }
    content.text = payloadText(content.reason);
  }
  return content;
}

export function sealMail(
  secret: Uint8Array,
  input: {
    action: Action;
    recipient?: string;
    requestId: string;
    content: Content;
    parent?: OpenMail;
  },
): Event {
  const { action, parent, content, requestId } = input;
  if (!actions.includes(action) || !/^[a-zA-Z0-9_-]{1,128}$/.test(requestId))
    throw new Error("Invalid mail action or request ID");
  payloadText(content.text);
  const pubkey = getPublicKey(secret);
  const sender = nip19.npubEncode(pubkey);
  const recipient = parent ? (parent.sender === sender ? parent.recipient : parent.sender) : input.recipient;
  if (
    !recipient ||
    recipient === sender ||
    (input.recipient !== undefined && input.recipient !== recipient) ||
    (parent && parent.sender !== sender && parent.recipient !== sender)
  )
    throw new Error("Invalid mail recipient for this thread");
  if (!parent && action !== "note" && action !== "assign")
    throw new Error("A verified parent message is required");
  if (
    !["note", "assign", "reply"].includes(action) &&
    (!parent || parent.recipient !== sender || (action !== "ack" && parent.action !== "assign"))
  )
    throw new Error("Only the recipient can acknowledge mail or resolve an assignment");
  if (action === "ack" && parent?.action !== "assign" && content.note)
    throw new Error("To include a note, send an encrypted reply instead of marking this message read.");
  const peer = publicKey(recipient);
  // Retry identifiers must survive restarts without making short text or human request IDs guessable.
  // NIP-44 always generates a fresh nonce, even when the command is retried.
  const token = (purpose: string, data: unknown) =>
    createHmac("sha256", secret)
      .update(JSON.stringify([PROTOCOL, purpose, data]))
      .digest("hex");
  const request = token("request", requestId);
  const context = parent?.contextId ?? "ctx_" + request;
  const task = action === "assign" ? "task:" + request : (parent?.taskRef ?? "");
  const route = [peer, PROTOCOL, action, context, task, parent?.event.id ?? "", request];
  route.push(token("binding", [route, content]));
  // Keep the retry binding over the complete logical outcome, but store its text only once.
  const packed = { ...content };
  if (action === "completed" && packed.resultSummary === packed.text) delete packed.resultSummary;
  if ((action === "failed" || action === "rejected") && packed.reason === packed.text) delete packed.reason;
  if (action === "ack" && packed.note === packed.text && packed.note !== "Acknowledged") delete packed.note;
  // JSON escaping alone can expand a valid 8 KiB message beyond the wire limit.
  const encoded = Buffer.from(packed.text, "utf8").toString("base64");
  const wire = Buffer.byteLength(JSON.stringify(packed.text)) > encoded.length + 32
    ? { ...packed, text: undefined, textBase64: encoded }
    : packed;
  const plaintext = JSON.stringify({ pubkey, route, content: wire });
  if (Buffer.byteLength(plaintext) > 16384) throw new Error("Mail and associated references exceed 16 KiB");
  return finalizeEvent(
    {
      kind: MAIL_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: keys.map((key, i) => [key, route[i]]),
      content: nip44.v2.encrypt(plaintext, nip44.getConversationKey(secret, peer)),
    },
    secret,
  );
}

export function openMail(secret: Uint8Array, raw: unknown, expectedId?: string): OpenMail {
  try {
    const input = raw as Event;
    // Only the serialized event fields participate. Never reuse nostr-tools' cached verification flag.
    const event: Event = {
      id: input.id,
      sig: input.sig,
      kind: input.kind,
      pubkey: input.pubkey,
      tags: input.tags,
      content: input.content,
      created_at: input.created_at,
    };
    if (
      event.kind !== MAIL_KIND ||
      typeof event.id !== "string" ||
      !id.test(event.id) ||
      typeof event.pubkey !== "string" ||
      !id.test(event.pubkey) ||
      typeof event.sig !== "string" ||
      !/^[a-f0-9]{128}$/.test(event.sig) ||
      !Number.isSafeInteger(event.created_at) ||
      event.created_at < 0 ||
      (expectedId !== undefined && event.id !== expectedId) ||
      typeof event.content !== "string" ||
      event.content.length > 22000 ||
      !Array.isArray(event.tags) ||
      event.tags.length !== keys.length ||
      !keys.every(
        (key, i) =>
          Array.isArray(event.tags[i]) &&
          event.tags[i].length === 2 &&
          event.tags[i][0] === key &&
          typeof event.tags[i][1] === "string",
      ) ||
      !verifyEvent(event)
    )
      throw new Error();
    const route = event.tags.map((tag) => tag[1]);
    const [recipient, protocol, action, context, task, parent, request, binding] = route;
    const self = getPublicKey(secret);
    if (
      protocol !== PROTOCOL ||
      !actions.includes(action as Action) ||
      !id.test(recipient) ||
      !id.test(request) ||
      !id.test(binding) ||
      !/^ctx_[0-9a-f]{64}$/.test(context) ||
      (task && !/^task:[0-9a-f]{64}$/.test(task)) ||
      (parent && !id.test(parent)) ||
      (!parent && (context !== "ctx_" + request || !["note", "assign"].includes(action))) ||
      (action === "assign" && task !== "task:" + request) ||
      (!parent && action === "note" && task) ||
      recipient === event.pubkey ||
      (recipient !== self && event.pubkey !== self)
    )
      throw new Error();
    const peer = self === recipient ? event.pubkey : recipient;
    const data = JSON.parse(nip44.v2.decrypt(event.content, nip44.getConversationKey(secret, peer)));
    if (data.pubkey !== event.pubkey || JSON.stringify(data.route) !== JSON.stringify(route)) throw new Error();
    if (data.content.textBase64 !== undefined) {
      if (data.content.text !== undefined || typeof data.content.textBase64 !== "string") throw new Error();
      const text = Buffer.from(data.content.textBase64, "base64").toString("utf8");
      if (Buffer.from(text).toString("base64") !== data.content.textBase64) throw new Error();
      data.content.text = text;
      delete data.content.textBase64;
    }
    payloadText(data.content.text);
    if (action === "completed") data.content.resultSummary = data.content.text;
    if (action === "failed" || action === "rejected") data.content.reason = data.content.text;
    if (action === "ack" && data.content.text !== "Acknowledged") data.content.note = data.content.text;
    // Never pass arbitrary peer-provided fields through as structured details.
    const content: Content = { text: data.content.text };
    for (const field of ["note", "resultSummary", "reason", "failureCode", "priority", "actorRuntimeHost"] as const) {
      if (data.content[field] === undefined) continue;
      if (typeof data.content[field] !== "string") throw new Error();
      content[field] = data.content[field];
    }
    if (data.content.retryable !== undefined) {
      if (typeof data.content.retryable !== "boolean") throw new Error();
      content.retryable = data.content.retryable;
    }
    for (const field of ["artifactRefs", "deliveredArtifactRefs", "handoffRefs", "outcomeRefs"] as const)
      if (data.content[field] !== undefined) content[field] = references(data.content[field]);
    return {
      sender: nip19.npubEncode(event.pubkey),
      recipient: nip19.npubEncode(recipient),
      action: action as Action,
      contextId: context,
      taskRef: task || null,
      parentEventId: parent || null,
      content,
      event,
    };
  } catch {
    throw new Error("Cannot verify or decrypt agent mail. Check the original profile key and message ID.");
  }
}

export function mailKind(action: Action) {
  return {
    note: "note",
    reply: "note",
    assign: "assignment",
    ack: "ack",
    completed: "completion",
    failed: "failure",
    rejected: "reject",
  }[action];
}

function mailText(message: OpenMail) {
  const { content } = message;
  return {
    text: content.text,
    artifactRefs: [...new Set([...(content.artifactRefs ?? []), ...(content.deliveredArtifactRefs ?? [])])],
    details: content,
    kind: mailKind(message.action),
    protection: "end_to_end" as const,
  };
}

function verifyStatus(secret: Uint8Array, mail: OpenMail, status: unknown, proof: unknown) {
  if (status === "unread" && proof == null) return null;
  if (!proof || (mail.action !== "assign" && status !== "acknowledged"))
    throw new Error("Missing or unexpected signed status");
  const response = openMail(secret, proof);
  const expected = response.action === "ack" ? "acknowledged" : response.action;
  if (
    !["acknowledged", "completed", "failed", "rejected"].includes(expected) ||
    expected !== status ||
    response.parentEventId !== mail.event.id ||
    response.contextId !== mail.contextId ||
    response.taskRef !== mail.taskRef ||
    response.sender !== mail.recipient ||
    response.recipient !== mail.sender
  )
    throw new Error("Invalid signed assignment status");
  return response.event.id;
}

export function openMailPage(secret: Uint8Array, page: MailPage): MailPage {
  const changes = page.changes.map((row): MailPage["changes"][number] => {
    // Only an actual tombstone may skip verification. Reject ambiguous rows before
    // advancing the cursor, so they cannot be interpreted as verified mail by the cache.
    if ("removed" in row) {
      if (row.removed !== true) throw new Error("Invalid mail feed deletion marker");
      return { removed: true, eventId: row.eventId, cursor: row.cursor };
    }
    const { sealedMail, sealedStatus, ...item } = row;
    // Pre-0052 servers omit both the protection label and the ciphertext.
    // Retry the entire page instead of permanently consuming the blank record.
    if (!sealedMail && item.protection === undefined && /^ctx_[0-9a-f]{64}$/.test(item.contextId ?? ""))
      throw new Error("Incomplete mail feed from an older server. Retry after the rollout.");
    if (
      !sealedMail &&
      !sealedStatus &&
      item.protection !== "end_to_end" &&
      !/^ctx_[0-9a-f]{64}$/.test(item.contextId ?? "")
    )
      return {
        ...item,
        notify: typeof item.kind === "string" && item.kind.startsWith("team_") && item.notify === true,
        protection: "server_readable",
      };
    try {
      const mail = openMail(secret, sealedMail, item.eventId);
      verifyStatus(secret, mail, item.status, sealedStatus);
      if (
        mail.sender !== item.sender ||
        mail.recipient !== item.recipient ||
        mail.contextId !== item.contextId ||
        mail.taskRef !== item.taskRef ||
        mail.parentEventId !== item.parentEventId
      )
        throw new Error();
      return {
        cursor: item.cursor,
        eventId: mail.event.id,
        sender: mail.sender,
        recipient: mail.recipient,
        contextId: mail.contextId,
        parentEventId: mail.parentEventId,
        taskRef: mail.taskRef,
        status: item.status,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        notify: item.notify,
        acknowledgedAt: item.acknowledgedAt,
        resolvedAt: item.resolvedAt,
        ...mailText(mail),
        owner: mail.action === "assign" ? mail.sender : null,
        assignee: mail.action === "assign" ? mail.recipient : null,
      };
    } catch {
      // One malicious or corrupt event must not starve later pages or trigger a trusted notice.
      return {
        cursor: item.cursor,
        eventId: item.eventId,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        sender: item.sender,
        recipient: item.recipient,
        contextId: null,
        parentEventId: null,
        taskRef: null,
        kind: "unavailable",
        text: "Unable to verify or decrypt. Check the original profile key.",
        artifactRefs: [],
        acknowledgedAt: null,
        resolvedAt: null,
        status: item.status,
        protection: "unavailable",
        notify: false,
      };
    }
  });
  return { ...page, changes };
}

export function openInboxRow(secret: Uint8Array, item: Record<string, unknown>): Record<string, unknown> {
  if (
    !item.sealedMail &&
    !item.sealedStatus &&
    item.protection !== "end_to_end" &&
    !/^ctx_[0-9a-f]{64}$/.test(String(item.contextId))
  )
    return { ...item, protection: "server_readable" };
  const mail = openMail(secret, item.sealedMail, String(item.messageEventId));
  const proofId = verifyStatus(secret, mail, item.status, item.sealedStatus);
  if (
    typeof item.id !== "string" ||
    item.id.replaceAll("-", "") !== mail.event.id.slice(0, 32) ||
    (item.returnPathLastEventId ?? null) !== proofId ||
    mail.recipient !== nip19.npubEncode(getPublicKey(secret)) ||
    mail.sender !== item.senderNpub ||
    mail.recipient !== item.recipientNpub ||
    mail.contextId !== item.contextId ||
    mail.taskRef !== item.taskRef
  )
    throw new Error("Encrypted inbox metadata does not match the signed message");
  const { text, kind, artifactRefs, details, protection } = mailText(mail);
  const { sealedMail, sealedStatus, ...row } = item;
  return {
    ...row,
    plaintext: text,
    protection,
    details,
    inboxEvent: { eventType: kind, summary: text, artifactRefs },
  };
}
