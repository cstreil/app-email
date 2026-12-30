import type { MessageNavigationEntry } from "@mailflare/plugin-sdk/host/app/api/messages/navigation/types";
import type { MessageDetailNavigationState } from "./message-detail-navigation-types";

const openedUnreadKey = "mailflare-navigation-opened-unread";

export function rememberOpenedUnreadMessage(messageId: string) {
	try {
		sessionStorage.setItem(openedUnreadKey, messageId);
	} catch {
		// Navigation remains available when browser storage is disabled.
	}
}

export function takeOpenedUnreadMessage(): string | null {
	try {
		const messageId = sessionStorage.getItem(openedUnreadKey);
		sessionStorage.removeItem(openedUnreadKey);
		return messageId;
	} catch {
		return null;
	}
}

/** The hand-off left by the list, without consuming it, so the first navigation request already keeps it. */
export function peekOpenedUnreadMessage(): string | null {
	try {
		return sessionStorage.getItem(openedUnreadKey);
	} catch {
		return null;
	}
}

/**
 * The message auto-advance opens once `currentId` leaves the list: the one below it in the list
 * (older), else the one above. List order, not the arrows' unread-first order, so it lands on the
 * neighbour you see.
 */
export function getAutoAdvanceId(entries: MessageNavigationEntry[], currentId: string): string | null {
	const index = entries.findIndex((entry) => entry.id === currentId);
	if (index < 0) return null;
	return entries[index + 1]?.id ?? entries[index - 1]?.id ?? null;
}

export function getMessageDetailNavigationState(
	entries: MessageNavigationEntry[],
	currentId: string,
	options?: { startPosition?: number; total?: number },
): MessageDetailNavigationState {
	// Position and arrows follow the list exactly as shown, never an unread-first reordering.
	const index = entries.findIndex((entry) => entry.id === currentId);
	const unread = entries.filter((entry) => entry.unread);
	const unreadIndex = index >= 0 ? unread.findIndex((entry) => entry.id === currentId) : -1;
	return {
		previousId: index > 0 ? entries[index - 1].id : null,
		nextId: index >= 0 ? entries[index + 1]?.id ?? null : null,
		unreadOrder: unreadIndex >= 0 ? unreadIndex + 1 : 0,
		totalUnread: unread.length,
		position: index >= 0 ? (options?.startPosition ?? 1) + index : 0,
		total: options?.total ?? entries.length,
	};
}
