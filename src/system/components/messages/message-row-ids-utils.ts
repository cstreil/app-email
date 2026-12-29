import type { Message } from "@mailflare/plugin-sdk/host/hooks/types";
import type { RowMessageAction } from "@mailflare/plugin-sdk/host/components/messages/types";
import type { BulkMessageAction } from "@mailflare/plugin-sdk/host/app/api/messages/bulk/types";

export type MessageRowIds = Pick<Message, "id" | "threadMessageIds" | "inboundMessageIds">;

/** The messages of the row an action acts on. */
export function getRowMessageIds(message: MessageRowIds): string[] {
	return message.threadMessageIds ?? [message.id];
}

/** Archive and inbox on the page of a label leave the sent replies of its conversations alone. */
export function getRowActionMessageIds(message: MessageRowIds, action: RowMessageAction | BulkMessageAction): string[] {
	if ((action === "archive" || action === "inbox") && message.inboundMessageIds !== undefined) return message.inboundMessageIds;
	return getRowMessageIds(message);
}

/** A drag from the page of a label carries only the inbound mail of its conversations. */
export function getRowDragMessageIds(message: MessageRowIds): string[] {
	return message.inboundMessageIds !== undefined ? message.inboundMessageIds : getRowMessageIds(message);
}
