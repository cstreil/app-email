import type { messages } from "@mailflare/plugin-sdk/host/db/schema";
import { mailboxIdsFor } from "./email-objects";
import { unescapeJsonPointer } from "./request-utils";
import type { JmapSetError, MailboxRef } from "./types";

type MessageRow = typeof messages.$inferSelect;

function invalidMailboxIds(description: string): { error: JmapSetError } {
	return { error: { type: "invalidProperties", properties: ["mailboxIds"], description } };
}

function idSet(value: unknown): string[] | null {
	if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
	if (value && typeof value === "object") return Object.entries(value as Record<string, unknown>).filter(([, on]) => !!on).map(([id]) => id);
	return null;
}

export type MailboxPatchRequest = {
	/** The mailbox id the client wants the message in. */
	targetId: string;
	/** True when the client only added a mailbox and the server had to drop the old one to keep one. */
	impliedActual: boolean;
};

/**
 * What a patch or whole set of `mailboxIds` asks for. A message is always in
 * exactly one mailbox:
 *  - a whole set with two ids is `tooManyMailboxes`;
 *  - a patch that adds one id next to the current id moves the message there, so a
 *    client that adds the new mailbox and removes the old one in a later request
 *    ends in the new one;
 *  - a patch that removes the only id is refused instead of leaving no mailbox.
 */
export function parseMailboxPatch(row: MessageRow, patch: Record<string, unknown>): MailboxPatchRequest | { error: JmapSetError } | null {
	const current = Object.keys(mailboxIdsFor(row))[0] ?? null;
	const hasWhole = Object.hasOwn(patch, "mailboxIds");
	const entryKeys = Object.keys(patch).filter((key) => key.startsWith("mailboxIds/"));
	if (hasWhole && entryKeys.length > 0) return { error: { type: "invalidPatch", description: "Do not set mailboxIds and a mailboxIds entry in one update" } };
	if (hasWhole) {
		const listed = idSet(patch.mailboxIds);
		if (listed === null) return invalidMailboxIds("mailboxIds must be an object of mailbox id to true");
		const unique = [...new Set(listed)];
		if (unique.length === 0) return invalidMailboxIds("A message belongs to at least one mailbox");
		if (unique.length > 1) return { error: { type: "tooManyMailboxes", description: "A message can only be in one mailbox" } };
		if (unique[0] === current) return null;
		return { targetId: unique[0], impliedActual: false };
	}
	if (entryKeys.length === 0) return null;
	const result = new Set<string>(current ? [current] : []);
	for (const key of entryKeys) {
		const id = unescapeJsonPointer(key.slice("mailboxIds/".length));
		if (patch[key]) result.add(id);
		else result.delete(id);
	}
	if (result.size === 0) return invalidMailboxIds("A message belongs to at least one mailbox; add the new mailbox in the same patch or an earlier request");
	const ids = [...result];
	if (ids.length === 1) {
		if (ids[0] === current) return null;
		return { targetId: ids[0], impliedActual: false };
	}
	const added = ids.filter((id) => id !== current);
	if (added.length === 1) return { targetId: added[0], impliedActual: true };
	return { error: { type: "tooManyMailboxes", description: "A message can only be in one mailbox" } };
}

/**
 * The row change for moving a message to another mailbox, following the folder
 * and label plan: a folder takes received or sent mail with its direction;
 * drafts and never-sent mail only move to Trash and are never turned into sent
 * mail; received mail never moves to Sent and sent mail never moves to Inbox.
 */
export function planMailboxMove(row: MessageRow, target: MailboxRef, options: { allowDraftSend?: boolean } = {}): { set: Partial<MessageRow> } | { error: JmapSetError } {
	const invalid = (description: string) => ({ error: { type: "invalidProperties", properties: ["mailboxIds"], description } });
	const status = row.status;
	const isDraft = status === "draft" || status === "template";
	const trashedDraft = status === "trash" && row.privateDraft;
	// A draft in Trash keeps $draft and can be restored to Drafts.
	if (trashedDraft) {
		if (target.kind === "role" && target.role === "drafts") return { set: { status: "draft", folderId: null } };
		if (target.kind === "role" && target.role === "trash") return { set: { status: "trash", folderId: null } };
		return invalid("A draft in Trash can only be restored to Drafts");
	}
	// A successful submission may turn its own draft into the sent message (onSuccessUpdateEmail).
	if (options.allowDraftSend && isDraft && target.kind === "role" && target.role === "sent") {
		return { set: { status: "sent", folderId: null, privateDraft: false, read: true } };
	}
	const neverSent = row.privateDraft || isDraft || status === "queued" || status === "failed";
	if (neverSent) {
		if (target.kind === "role" && target.role === "trash") return { set: { status: "trash", folderId: null, ...(status === "failed" ? { privateDraft: true } : {}) } };
		return invalid(status === "queued" || status === "failed" ? "Scheduled mail cannot be moved" : "Drafts can only be moved to Trash");
	}
	if (!["received", "sent", "archived", "spam", "trash"].includes(status)) return invalid("This message cannot be moved");
	if (target.kind === "folder") {
		return { set: { status: row.direction === "outbound" ? "sent" : "received", folderId: target.folderId } };
	}
	if (target.kind !== "role") return invalid("Choose a folder or system mailbox");
	switch (target.role) {
		case "trash":
			return { set: { status: "trash", folderId: null } };
		case "inbox":
			if (row.direction === "outbound") return invalid("Sent mail cannot be moved to Inbox");
			return { set: { status: "received", folderId: null } };
		case "archive":
			return { set: { status: "archived", folderId: null } };
		case "junk":
			if (row.direction === "outbound") return invalid("Sent mail cannot be moved to Spam");
			return { set: { status: "spam", folderId: null } };
		case "sent":
			if (row.direction === "inbound") return invalid("Received mail cannot be moved to Sent");
			return { set: { status: "sent", folderId: null } };
		case "drafts":
			return invalid("Mail can only be created in Drafts");
	}
}
