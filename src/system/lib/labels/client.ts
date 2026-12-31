"use client";

import { useEffect, useState } from "react";
import { authFetch } from "@mailflare/plugin-sdk/host/lib/auth/client";
import { invalidateFolderCache } from "@mailflare/plugin-sdk/host/lib/folders/client";
import { performMessageAction } from "@mailflare/plugin-sdk/host/lib/messages/actions/client";
import type { LabelChip } from "@mailflare/plugin-sdk/host/lib/labels/types";

export type MailLabel = {
	id: string;
	mailboxId: string;
	name: string;
	color: string;
	keyword?: string;
	sortOrder: number;
};

export class LabelRequestError extends Error {
	constructor(message: string, readonly code?: string) {
		super(message);
		this.name = "LabelRequestError";
	}
}

function errorFrom(body: unknown, fallback: string): { message: string; code?: string } {
	if (body && typeof body === "object") {
		const record = body as { error?: unknown; code?: unknown };
		return {
			message: typeof record.error === "string" ? record.error : fallback,
			code: typeof record.code === "string" ? record.code : undefined,
		};
	}
	return { message: fallback };
}

function announceLabelsChanged() {
	invalidateFolderCache();
	window.dispatchEvent(new Event("mailflare:folders-changed"));
	window.dispatchEvent(new Event("mailflare:messages-changed"));
}

export async function fetchLabels(mailboxId: string): Promise<MailLabel[]> {
	const params = new URLSearchParams({ mailboxId });
	const response = await authFetch(`/api/labels?${params.toString()}`, { cache: "no-store" });
	if (!response.ok) {
		const error = errorFrom(await response.json().catch(() => null), "Unable to load labels");
		throw new LabelRequestError(error.message, error.code);
	}
	const data = (await response.json().catch(() => null)) as { labels?: MailLabel[] } | null;
	return data?.labels ?? [];
}

export async function createLabel(mailboxId: string, input: { name: string; color?: string }): Promise<MailLabel> {
	const response = await authFetch("/api/labels", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ mailboxId, name: input.name, ...(input.color ? { color: input.color } : {}) }),
	});
	const data = (await response.json().catch(() => null)) as unknown;
	if (!response.ok || !data || typeof data !== "object" || !("id" in data) || typeof data.id !== "string") {
		const error = errorFrom(data, "Unable to create the label");
		throw new LabelRequestError(error.message, error.code);
	}
	const label = data as MailLabel;
	announceLabelsChanged();
	return label;
}

export async function updateLabel(id: string, patch: { name?: string; color?: string; sortOrder?: number }): Promise<MailLabel> {
	const response = await authFetch(`/api/labels/${encodeURIComponent(id)}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(patch),
	});
	const data = (await response.json().catch(() => null)) as unknown;
	if (!response.ok || !data || typeof data !== "object" || !("id" in data) || typeof data.id !== "string") {
		const error = errorFrom(data, "Unable to update the label");
		throw new LabelRequestError(error.message, error.code);
	}
	const label = data as MailLabel;
	announceLabelsChanged();
	return label;
}

/** Deletes a label. Full access is required; it comes off every message. */
export async function deleteLabel(labelId: string): Promise<void> {
	const response = await authFetch(`/api/labels/${encodeURIComponent(labelId)}`, { method: "DELETE" });
	if (!response.ok) {
		const error = errorFrom(await response.json().catch(() => null), "Unable to delete the label");
		throw new LabelRequestError(error.message, error.code);
	}
	announceLabelsChanged();
}

/**
 * Adds and removes labels on messages through the reversible message action, so moves and labels share one undo toast.
 * The mail stays where it is.
 */
export async function setMessageLabels(
	messageIds: string[],
	change: { add?: string[]; remove?: string[] },
): Promise<void> {
	const add = change.add ?? [];
	const remove = change.remove ?? [];
	if (messageIds.length === 0 || (add.length === 0 && remove.length === 0)) return;
	await performMessageAction({ action: "label", messageIds, add, remove });
	window.dispatchEvent(new Event("mailflare:messages-changed"));
}

/** The labels of one message, read from its conversation. */
export async function getMessageLabels(messageId: string): Promise<LabelChip[]> {
	const response = await authFetch(`/api/messages/${encodeURIComponent(messageId)}/thread`, { cache: "no-store" });
	if (!response.ok) return [];
	const data = (await response.json().catch(() => null)) as { messages?: Array<{ id: string; labels?: LabelChip[] }> } | null;
	return data?.messages?.find((message) => message.id === messageId)?.labels ?? [];
}

/** The labels of every given message, by message id. Loads conversations in small parallel batches. */
export async function getLabelsForMessages(messageIds: string[]): Promise<Map<string, LabelChip[]>> {
	const ids = [...new Set(messageIds.filter(Boolean))];
	const result = new Map<string, LabelChip[]>();
	let index = 0;
	async function worker() {
		while (index < ids.length) {
			const id = ids[index++];
			const labels = await getMessageLabels(id).catch(() => []);
			result.set(id, labels);
		}
	}
	await Promise.all(Array.from({ length: Math.min(5, ids.length) }, () => worker()));
	return result;
}

/** The labels on one message; reloaded when labels are applied, removed or deleted. */
export function useMessageLabels(messageId: string, enabled = true) {
	const [state, setState] = useState<{ messageId: string; labels: LabelChip[] }>({ messageId, labels: [] });
	useEffect(() => {
		if (!enabled) return;
		let cancelled = false;
		const load = () => {
			getMessageLabels(messageId)
				.then((next) => {
					if (!cancelled) setState({ messageId, labels: next });
				})
				.catch(() => {});
		};
		load();
		window.addEventListener("mailflare:messages-changed", load);
		window.addEventListener("mailflare:folders-changed", load);
		return () => {
			cancelled = true;
			window.removeEventListener("mailflare:messages-changed", load);
			window.removeEventListener("mailflare:folders-changed", load);
		};
	}, [messageId, enabled]);
	return state.messageId === messageId ? state.labels : [];
}
