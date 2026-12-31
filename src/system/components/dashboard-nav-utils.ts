import type { MessageCounts, MessageFolder } from "@mailflare/plugin-sdk/host/hooks/types";
import { performMessageAction } from "@mailflare/plugin-sdk/host/lib/messages/actions/client";
import { endMailDrag } from "./messages/mail-drag";

export function getFolderNavCount(folder: MessageFolder, counts: MessageCounts["folders"]): number | undefined {
	return counts[folder].unread;
}

/** Moves mail from a sidebar drop to Inbox, Archive, Spam or Trash, with one undo toast. */
export async function moveMessagesToSystemFolder(messageIds: string[], action: "inbox" | "archive" | "spam" | "trash") {
	endMailDrag();
	await performMessageAction({ action, messageIds });
	window.dispatchEvent(new Event("mailflare:messages-changed"));
}
