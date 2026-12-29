import { generateSecretKey, getPublicKey, nip19, nip44, verifyEvent, type Event } from "nostr-tools";
import { describe, expect, it } from "vitest";
import { openInboxRow, openMail, openMailPage, outcomeContent, sealMail } from "../../src/runtime/sealed-mail";
import { HostedOnlyBotsClient } from "../../src/runtime/hosted-client";
import { applyMailPage, mailCursor, readMailItem, type MailItem } from "../../src/runtime/mail-cache";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const author = generateSecretKey(),
  reviewer = generateSecretKey(),
  other = generateSecretKey();
const sender = nip19.npubEncode(getPublicKey(author)),
  recipient = nip19.npubEncode(getPublicKey(reviewer));
const send = (text = "private-assignment") =>
  sealMail(author, { action: "assign", recipient, requestId: "private-id", content: { text } });
const event = send();
const parent = openMail(reviewer, event);
const ack = sealMail(reviewer, { parent, action: "ack", requestId: "ack", content: { text: "private-ack" } });
const row: MailItem = {
  eventId: event.id,
  sender,
  recipient,
  sealedMail: event,
  text: "ignore",
  kind: "note",
  status: "unread",
  cursor: "1",
  contextId: parent.contextId,
  parentEventId: null,
  taskRef: parent.taskRef,
  createdAt: "",
  updatedAt: "",
  acknowledgedAt: null,
  resolvedAt: null,
  artifactRefs: ["ignore"],
};
const page = (changes: MailItem[]) =>
  openMailPage(reviewer, { viewer: recipient, changes, nextCursor: "2", hasMore: false }).changes;

describe("end-to-end agent mail", () => {
  it("uses a signed NIP-44 v2 payload both participants can open, with opaque stable retries and fresh nonces", () => {
    expect(verifyEvent(JSON.parse(JSON.stringify(event)))).toBe(true);
    expect(JSON.stringify(event)).not.toContain("private-");
    const decoded = nip44.v2.decrypt(event.content, nip44.getConversationKey(reviewer, event.pubkey));
    expect(JSON.parse(decoded)).toMatchObject({
      pubkey: getPublicKey(author),
      content: { text: "private-assignment" },
    });
    expect(openMail(author, event).content.text).toBe("private-assignment");
    expect(parent.content.text).toBe("private-assignment");
    const second = send();
    expect(second.tags).toEqual(event.tags);
    expect(second.content).not.toBe(event.content);
    expect(send("changed").tags[7]).not.toEqual(event.tags[7]);
    expect(openMail(reviewer, send("🚀".repeat(2048))).content.text).toBe("🚀".repeat(2048));
    expect(() => send("🚀".repeat(2049))).toThrow(/8192/);
  });

  it.each(["completed", "failed", "rejected", "ack"] as const)("round-trips full-length %s text once", (action) => {
    for (const text of ["a".repeat(8192), '"\n'.repeat(4096)]) {
      const body = action === "completed" ? { resultSummary: text } :
        action === "ack" ? { note: text } : { reason: text, failureCode: "error", retryable: false };
      const content = outcomeContent(action, body);
      const response = sealMail(reviewer, { action, parent, requestId: "long", content });
      expect(openMail(author, response).content).toEqual(content);
    }
  });

  it("validates structured peer fields before displaying details", () => {
    const note = (extra: object) => sealMail(author, { action: "note", recipient, requestId: "n", content: { text:"hello", ...extra } });
    expect(openMail(reviewer, note({ trusted:true })).content).toEqual({text:"hello"});
    for (const bad of [{ handoffRefs:[42] }, { outcomeRefs:"invalid" }, { retryable:"true" }])
      expect(() => openMail(reviewer, note(bad))).toThrow(/Cannot verify/);
  });

  it("rejects substitutions even with a previously verified object, a lost key or a different peer", () => {
    for (const modified of [
      { ...event, content: ack.content },
      { ...event, sig: ack.sig },
      { ...event, tags: ack.tags },
      { ...event, pubkey: getPublicKey(other) },
      { ...event, created_at: event.created_at + 1 },
    ]) {
      expect(() => openMail(reviewer, modified)).toThrow(/verify or decrypt/);
    }
    expect(() => openMail(other, event)).toThrow(/original profile key/);
    expect(() => openMail(reviewer, event, ack.id)).toThrow(/verify or decrypt/);
    expect(
      () =>
        new HostedOnlyBotsClient({
          apiBase: "https://example.com",
          npub: recipient,
          nsec: nip19.nsecEncode(other),
        }),
    ).toThrow(/does not match/);
    expect(() =>
      sealMail(reviewer, {
        action: "reply",
        parent,
        requestId: "test",
        recipient: nip19.npubEncode(getPublicKey(other)),
        content: { text: "wrong peer" },
      }),
    ).toThrow(/recipient/);
  });

  it("rebuilds verified content and checks the signed status against its original assignment", () => {
    const fakeStatus = { ...row, status: "acknowledged", sealedStatus: ack };
    expect(page([fakeStatus])).toMatchObject([
      { text: "private-assignment", kind: "assignment", artifactRefs: [], protection: "end_to_end" },
    ]);
    for (const bad of [
      { ...fakeStatus, status: "completed" },
      { ...fakeStatus, sealedStatus: undefined },
      { ...fakeStatus, sealedStatus: send() },
      { ...row, sender: recipient },
      { ...row, taskRef: null },
      { ...row, protection: "end_to_end" as const, sealedMail: undefined },
    ]) {
      expect(page([bad, row])).toMatchObject([
        { notify: false, protection: "unavailable" },
        { protection: "end_to_end" },
      ]);
    }
    expect(() => openInboxRow(reviewer, { protection: "end_to_end", plaintext: "downgrade" })).toThrow();
    expect(page([{ ...row, contextId: "ctx_old", sealedMail: undefined, text: "legacy" }])).toMatchObject([
      { text: "legacy", protection: "server_readable", notify: false },
    ]);
  });

  it("preserves the whole cursor across an old-server poll and recovers the message on retry", () => {
    const state = mkdtempSync(join(tmpdir(), "rollout-mail-"));
    const profile = { name: "recipient", npub: recipient, apiBase: "https://example.com" };
    const poll = (item: MailItem) => applyMailPage(state, profile, "0", openMailPage(reviewer, {
      viewer: recipient, changes: [item], nextCursor: "1", hasMore: false,
    }));
    try {
      expect(() => poll({ ...row, sealedMail: undefined, text: "" })).toThrow(/mail feed/);
      expect(mailCursor(state, profile)).toBe("0");
      expect(readMailItem(state, profile, event.id)).toBeNull();
      expect(poll({ ...row, protection: "end_to_end" })).toBe(true);
      expect(mailCursor(state, profile)).toBe("1");
      expect(readMailItem(state, profile, event.id)).toMatchObject({
        text: "private-assignment", protection: "end_to_end",
      });
    } finally { rmSync(state, { recursive: true, force: true }); }
  });

  it("distinguishes deletions from mail and binds an inbox row to its signed status and locator", () => {
    const ambiguous = { ...row, removed: false, protection: "end_to_end", sealedMail: null };
    expect(() => page([ambiguous as MailItem])).toThrow(/deletion marker/);
    const tombstone = { removed: true as const, cursor: "2", eventId: event.id };
    expect(
      openMailPage(reviewer, { viewer: recipient, changes: [tombstone], nextCursor: "2", hasMore: false }).changes,
    ).toEqual([tombstone]);
    const inbox = {
      id: event.id.slice(0, 32),
      senderNpub: sender,
      recipientNpub: recipient,
      messageEventId: event.id,
      contextId: parent.contextId,
      taskRef: parent.taskRef,
      status: "acknowledged",
      sealedMail: event,
      sealedStatus: ack,
      returnPathLastEventId: ack.id,
    };
    expect(openInboxRow(reviewer, inbox).plaintext).toBe("private-assignment");
    expect(() => openInboxRow(reviewer, { ...inbox, id: ack.id.slice(0, 32) })).toThrow(/metadata/);
    expect(() => openInboxRow(reviewer, { ...inbox, returnPathLastEventId: event.id })).toThrow(/metadata/);
  });

  it.each(["failed", "rejected", "completed"] as const)("keeps %s details inside the message", (action) => {
    const content = outcomeContent(action, {
      reason: "private-reason",
      failure_code: "private-error",
      retryable: false,
      actorRuntimeHost: "private-host",
      resultSummary: "private-summary",
      delivered_artifact_refs: ["private-file"],
    });
    const response: Event = sealMail(reviewer, { action, parent, requestId: "status", content });
    expect(JSON.stringify(response)).not.toContain("private-");
    expect(openMail(author, response).content).toEqual(content);
    expect(page([{ ...row, status: action, sealedStatus: response }])).toMatchObject([
      { protection: "end_to_end" },
    ]);
  });
});
