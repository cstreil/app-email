import type { ReactNode } from "react";
import type { MessageNavigationEntry } from "@mailflare/plugin-sdk/host/app/api/messages/navigation/types";
import type { MessageFolderConfig } from "@mailflare/plugin-sdk/host/components/messages/types";

export type MessageDetailNavigationProviderProps = {
	children: ReactNode;
	config: MessageFolderConfig;
	currentMessageId?: string;
};

export type MessageDetailNavigationProps = {
	messageId: string;
	unread: boolean;
};

export type MessageDetailNavigationSnapshot = {
	key: string;
	entries: MessageNavigationEntry[];
	hasNewer?: boolean;
	hasOlder?: boolean;
	/** 1-based position of the first entry in the whole list. */
	startPosition?: number;
	total?: number;
};

export type OpenedUnreadMessages = {
	key: string;
	ids: Set<string>;
};

export type MessageDetailNavigationContextValue = {
	entries: MessageNavigationEntry[];
	hrefPrefix: string;
	startPosition?: number;
	total?: number;
	recordUnread: (messageId: string) => void;
	/** Hides a message that was moved out of this list until the window reloads. */
	dropEntry: (messageId: string) => void;
};

export type MessageDetailNavigationState = {
	previousId: string | null;
	nextId: string | null;
	unreadOrder: number;
	totalUnread: number;
	position: number;
	total: number;
};
