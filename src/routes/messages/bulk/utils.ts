import type { BulkMessageAction, PermanentDeleteFolder } from "@mailflare/plugin-sdk/host/app/api/messages/bulk/types";

const allowedBulkActions = new Set<BulkMessageAction>([
	"archive",
	"trash",
	"spam",
	"read",
	"unread",
	"inbox",
	"folder",
	"delete",
]);

export function isAllowedBulkMessageAction(action: unknown): action is BulkMessageAction {
	return typeof action === "string" && allowedBulkActions.has(action as BulkMessageAction);
}

export function getStatusForBulkAction(action: BulkMessageAction): string | null {
	if (action === "archive") return "archived";
	if (action === "trash") return "trash";
	if (action === "spam") return "spam";
	if (action === "inbox") return "received";
	if (action === "folder") return "received";
	return null;
}

export function getReadValueForBulkAction(action: BulkMessageAction): boolean | null {
	if (action === "read") return true;
	if (action === "unread") return false;
	return null;
}

/**
 * Permanent deletion is only offered for mail the user already threw away, so a
 * stray "delete" can never destroy something still in the inbox, a folder or Sent.
 */
export function isPermanentlyDeletableStatus(status: string | null | undefined): status is PermanentDeleteFolder {
	return status === "trash" || status === "spam";
}

export function isPermanentDeleteFolder(folder: unknown): folder is PermanentDeleteFolder {
	return folder === "trash" || folder === "spam";
}

/** Statuses that may be filed into a folder: nothing queued, scheduled, failed, draft or template. */
export const FOLDER_MOVE_STATUSES = ["received", "sent", "archived", "spam", "trash"] as const;

/**
 * Moving into a folder applies only to mail already in that folder's mailbox.
 * Unsent mail (drafts, templates, scheduled sends and private drafts) stays out.
 */
export function canMoveToFolder(message: { mailboxId: string | null; status?: string | null; privateDraft?: boolean | null }, folderMailboxId: string): boolean {
	return message.mailboxId === folderMailboxId
		&& !message.privateDraft
		&& (FOLDER_MOVE_STATUSES as readonly string[]).includes(message.status ?? "");
}
