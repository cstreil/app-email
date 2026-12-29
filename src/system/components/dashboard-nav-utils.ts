import type { MessageCounts, MessageFolder } from "@mailflare/plugin-sdk/host/hooks/types";
import { performMessageAction } from "@mailflare/plugin-sdk/host/lib/messages/actions/client";
import { setConversationLabel } from "../lib/labels/client";

export function getFolderNavCount(folder: MessageFolder, counts: MessageCounts["folders"]): number | undefined {
	return counts[folder].unread;
}

async function moveMessages(payload: { messageIds: string[]; action: "archive" | "spam" | "trash" | "folder"; folderId?: string }) {
	await performMessageAction(payload);
}

export function moveMessagesToSystemFolder(messageIds: string[], action: "archive" | "spam" | "trash") {
	return moveMessages({ messageIds, action });
}

/** A drop on a label: from the inbox the mail moves there, so it is archived as well. On a label's page only the label is added. */
export async function dropMessagesOnLabel(messageIds: string[], labelId: string, pathname: string) {
	await Promise.all(messageIds.map((messageId) => setConversationLabel(messageId, labelId, true)));
	if (!pathname.startsWith("/labels/")) await moveMessagesToSystemFolder(messageIds, "archive");
}
