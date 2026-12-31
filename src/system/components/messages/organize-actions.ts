"use client";

import { performMessageAction } from "@mailflare/plugin-sdk/host/lib/messages/actions/client";
import { folderPathText } from "@mailflare/plugin-sdk/host/lib/folders/tree";
import type { Message } from "@mailflare/plugin-sdk/host/hooks/types";
import type { Translator } from "@mailflare/plugin-sdk/host/lib/i18n/utils";
import type { TranslationKey } from "@mailflare/plugin-sdk/host/lib/i18n/types";
import { setMessageLabels } from "../../lib/labels/client";

/** Moves messages into a folder, with one undo toast for the whole move. */
export async function moveMessagesToFolder(messageIds: string[], folderId: string): Promise<void> {
	await performMessageAction({ action: "folder", messageIds, folderId });
	window.dispatchEvent(new Event("mailflare:messages-changed"));
}

/** Moves messages to a system folder (inbox, archive, spam, trash), with undo. */
export async function moveMessagesToSystemFolder(messageIds: string[], action: "inbox" | "archive" | "spam" | "trash"): Promise<void> {
	await performMessageAction({ action, messageIds });
	window.dispatchEvent(new Event("mailflare:messages-changed"));
}

/** Adds and/or removes labels on messages; the mail stays where it is. */
export async function labelMessages(messageIds: string[], change: { add?: string[]; remove?: string[] }): Promise<void> {
	await setMessageLabels(messageIds, change);
}

const FOLDER_ERROR_KEYS: Record<string, TranslationKey> = {
	name_taken: "folders.error.nameTaken",
	name_invalid: "folders.error.nameInvalid",
	too_deep: "folders.error.tooDeep",
	too_many: "folders.error.tooMany",
	loop: "folders.error.loop",
	not_found: "folders.error.notFound",
};

const LABEL_ERROR_KEYS: Record<string, TranslationKey> = {
	name_taken: "labels.error.nameTaken",
	name_invalid: "labels.error.nameInvalid",
	keyword_taken: "labels.error.keywordTaken",
	too_many: "labels.error.tooMany",
	not_found: "labels.error.notFound",
};

function errorKey(error: unknown, keys: Record<string, TranslationKey>): TranslationKey | undefined {
	if (!error || typeof error !== "object" || !("code" in error)) return undefined;
	const code = error.code;
	return typeof code === "string" ? keys[code] : undefined;
}

export function folderErrorText(t: Translator, error: unknown, fallback: TranslationKey = "navigation.updateFolderFailed"): string {
	const key = errorKey(error, FOLDER_ERROR_KEYS);
	if (key) return t(key);
	if (error instanceof Error && error.message) return error.message;
	return t(fallback);
}

export function labelErrorText(t: Translator, error: unknown, fallback: TranslationKey = "label.changeFailed"): string {
	const key = errorKey(error, LABEL_ERROR_KEYS);
	if (key) return t(key);
	if (error instanceof Error && error.message) return error.message;
	return t(fallback);
}

/** Focuses the list row a dialog was opened from, once the dialog has closed. */
export function focusMessageRow(messageId: string | undefined): void {
	if (!messageId) return;
	requestAnimationFrame(() => {
		for (const row of document.querySelectorAll<HTMLElement>("[data-message-id]")) {
			if (row.dataset.messageId === messageId || row.dataset.messageIds?.split(" ").includes(messageId)) {
				row.focus();
				return;
			}
		}
	});
}

const PLACE_KEYS: Record<string, TranslationKey> = {
	inbox: "navigation.inbox",
	sent: "navigation.sent",
	drafts: "navigation.drafts",
	archived: "navigation.archived",
	spam: "navigation.spam",
	trash: "navigation.trash",
};

/** The folder or system place of a row, for lists where mail can be filed in several places. */
export function messagePlaceText(
	message: Pick<Message, "folderId" | "status" | "direction">,
	folders: Array<{ id: string; name: string; parentId?: string | null; mailboxId?: string }>,
	t: Translator,
): string | null {
	if (message.folderId) {
		const found = folders.find((folder) => folder.id === message.folderId);
		if (found) return folderPathText(folders, message.folderId, " / ");
		return null;
	}
	if (message.status === "received") return t("navigation.inbox");
	if (message.status === "sent" || message.status === "queued" || message.status === "failed") return t("navigation.sent");
	if (message.status === "draft" || message.status === "template") return t("navigation.drafts");
	const key = PLACE_KEYS[message.status];
	if (key) return t(key);
	return message.direction === "outbound" ? t("navigation.sent") : t("navigation.inbox");
}
