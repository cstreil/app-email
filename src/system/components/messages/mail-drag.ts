"use client";

import { useSyncExternalStore } from "react";

export const FOLDER_DRAG_MIME = "application/x-mailflare-folder-id";
export const MESSAGE_DRAG_MIME = "application/x-mailflare-message-ids";
export const LABEL_DRAG_MIME = "application/x-mailflare-label-id";

export type MailDragState =
	| { kind: "messages"; messageIds: string[] }
	| { kind: "folder"; folderId: string; mailboxId?: string }
	| { kind: "label"; labelId: string; mailboxId?: string }
	| null;

let current: MailDragState = null;
const listeners = new Set<() => void>();

function emit() {
	for (const listener of listeners) listener();
}

/** Remember what is being dragged in this tab so every drop target can show whether it accepts it. */
export function startMailDrag(state: NonNullable<MailDragState>): void {
	current = state;
	emit();
}

export function endMailDrag(): void {
	if (!current) return;
	current = null;
	emit();
}

export function getMailDrag(): MailDragState {
	return current;
}

export function subscribeMailDrag(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function useMailDrag(): MailDragState {
	return useSyncExternalStore(subscribeMailDrag, getMailDrag, () => null);
}

export function setFolderDragData(dataTransfer: DataTransfer, folderId: string): void {
	dataTransfer.effectAllowed = "move";
	dataTransfer.setData(FOLDER_DRAG_MIME, folderId);
	dataTransfer.setData("text/plain", folderId);
}

export function setLabelDragData(dataTransfer: DataTransfer, labelId: string): void {
	dataTransfer.effectAllowed = "move";
	dataTransfer.setData(LABEL_DRAG_MIME, labelId);
	dataTransfer.setData("text/plain", labelId);
}

export function readDraggedFolderId(dataTransfer: DataTransfer): string | null {
	try {
		return dataTransfer.getData(FOLDER_DRAG_MIME) || null;
	} catch {
		return null;
	}
}

export function readDraggedLabelId(dataTransfer: DataTransfer): string | null {
	try {
		return dataTransfer.getData(LABEL_DRAG_MIME) || null;
	} catch {
		return null;
	}
}

export function readDraggedMessageIds(dataTransfer: DataTransfer): string[] | null {
	try {
		const raw = dataTransfer.getData(MESSAGE_DRAG_MIME);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as { messageIds?: unknown };
		return Array.isArray(parsed.messageIds) ? parsed.messageIds.filter((id): id is string => typeof id === "string" && id.length > 0) : null;
	} catch {
		return null;
	}
}

/** The active drag, falling back to the drag payload when a browser only exposes it on drop. */
export function dragPayloadFrom(dataTransfer: DataTransfer): MailDragState {
	const active = getMailDrag();
	if (active) return active;
	const folderId = readDraggedFolderId(dataTransfer);
	if (folderId) return { kind: "folder", folderId };
	const labelId = readDraggedLabelId(dataTransfer);
	if (labelId) return { kind: "label", labelId };
	const messageIds = readDraggedMessageIds(dataTransfer);
	return messageIds && messageIds.length > 0 ? { kind: "messages", messageIds } : null;
}
