import type { messages } from "@mailflare/plugin-sdk/host/db/schema";
import { mailboxIdsFor } from "./email-objects";
import { decodeMailboxRef, encodeMailboxRef, roleShowsLabels, statusToRole } from "./ids";
import { unescapeJsonPointer } from "./request-utils";
import type { JmapSetError, SystemRole } from "./types";

type MessageRow = typeof messages.$inferSelect;

export type MailboxChange = {
	/** The system mailbox to move the message to; undefined when it stays where it is. */
	role?: SystemRole;
	/** Labels to put on, and take off, the whole conversation. */
	add: string[];
	remove: string[];
	/** The message's `mailboxIds` afterwards, when they are not the ones the client asked for. */
	actual?: Record<string, boolean>;
};

/** The ids a patch asks for: the whole set, or the current one with single entries changed. Null when it does not touch them. */
function requestedIds(patch: Record<string, unknown>, current: string[]): { ids: string[]; whole: boolean } | null {
	if (patch.mailboxIds && typeof patch.mailboxIds === "object") {
		return { ids: Object.entries(patch.mailboxIds).filter(([, on]) => on).map(([id]) => id), whole: true };
	}
	const ids = new Set(current);
	let touched = false;
	for (const [key, value] of Object.entries(patch)) {
		if (!key.startsWith("mailboxIds/")) continue;
		touched = true;
		const id = unescapeJsonPointer(key.slice("mailboxIds/".length));
		if (value) ids.add(id);
		else ids.delete(id);
	}
	return touched ? { ids: [...ids], whole: false } : null;
}

/**
 * What a patch of `mailboxIds` does to a message that carries `labels`.
 *
 * A message is in one system mailbox and carries any number of labels, and a label belongs to the
 * conversation. Some requests are read as a person means them rather than to the letter, and the
 * answer then carries the ids the message really has (RFC 8620 §5.3):
 *  - only labels: the mail was moved to a label, so it leaves the inbox for the archive, as in Gmail.
 *    It leaves Trash and Spam too, where it would be deleted although the person just filed it;
 *  - a patch that adds a system mailbox and does not remove the current one: a move to the new one. A
 *    client that has not yet heard that its move to a label archived the mail undoes it this way;
 *  - a whole set that names another system mailbox and no label: a move by a client that knows one
 *    mailbox per message. The labels stay, or archiving one mail would strip its conversation;
 *  - a move to Trash or Spam: the labels stay with the conversation, though the mail does not show them there.
 */
export function resolveMailboxPatch(row: MessageRow, labels: string[], patch: Record<string, unknown>, accessible: Set<string>): MailboxChange | { error: JmapSetError } | null {
	const invalid = (description: string) => ({ error: { type: "invalidProperties", properties: ["mailboxIds"], description } });
	const current = Object.keys(mailboxIdsFor(row, labels));
	const requested = requestedIds(patch, current);
	if (!requested) return null;

	// Mail filed under `folder_id` (before labels, or by a snooze or undo) is in no system mailbox until it moves.
	const from = row.folderId ? null : statusToRole(row.status);
	const wanted = new Set<string>();
	let roles: SystemRole[] = [];
	for (const id of requested.ids) {
		const ref = decodeMailboxRef(id);
		if (!ref || !accessible.has(ref.mailboxId)) return invalid("Unknown mailbox");
		if (ref.mailboxId !== row.mailboxId) return invalid("Messages cannot move between accounts' mailboxes");
		if (ref.kind === "account") return invalid("Choose a folder or system mailbox");
		if (ref.kind === "role") roles.push(ref.role);
		else wanted.add(ref.folderId);
	}
	if (roles.length > 1 && !requested.whole) roles = roles.filter((role) => role !== from);
	if (roles.length > 1) return invalid("A message belongs to one system mailbox");
	if (requested.ids.length === 0) return invalid("A message belongs to at least one mailbox");

	const asked = Object.fromEntries(requested.ids.map((id) => [id, true]));
	if (sameIds(Object.keys(asked), current)) return { add: [], remove: [] };

	const target = roles[0] ?? (from && from !== "inbox" && roleShowsLabels(from) ? from : filedRole(row));
	const moved = target !== from;
	if (moved && target === "sent" && row.direction === "inbound") return invalid("Received mail cannot be moved to Sent");

	const shown = from && !roleShowsLabels(from) ? [] : labels;
	const keepLabels = !roleShowsLabels(target) || (requested.whole && moved && wanted.size === 0);
	const add = keepLabels ? [] : [...wanted].filter((id) => !shown.includes(id));
	const remove = keepLabels ? [] : shown.filter((id) => !wanted.has(id));
	const after = roleShowsLabels(target) ? [...new Set([...labels.filter((id) => !remove.includes(id)), ...add])] : [];
	const actual: Record<string, boolean> = { [encodeMailboxRef({ kind: "role", mailboxId: row.mailboxId!, role: target })]: true };
	for (const folderId of after) actual[encodeMailboxRef({ kind: "folder", mailboxId: row.mailboxId!, folderId })] = true;
	return { ...(moved ? { role: target } : {}), add, remove, ...(sameIds(Object.keys(asked), Object.keys(actual)) ? {} : { actual }) };
}

/** Where mail goes that leaves the inbox, Trash, Spam or an old folder for a label. A private draft was never sent, so it returns to Drafts. */
function filedRole(row: MessageRow): SystemRole {
	if (row.status === "draft" || row.privateDraft) return "drafts";
	return row.direction === "outbound" ? "sent" : "archive";
}

function sameIds(a: string[], b: string[]): boolean {
	return a.length === b.length && a.every((id) => b.includes(id));
}
