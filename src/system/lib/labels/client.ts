"use client";

import { useEffect, useState } from "react";
import { authFetch } from "@mailflare/plugin-sdk/host/lib/auth/client";
import { invalidateFolderCache } from "@mailflare/plugin-sdk/host/lib/folders/client";
import type { LabelChip } from "@mailflare/plugin-sdk/host/lib/labels/types";

async function readError(response: Response, fallback: string) {
	const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
	return typeof body?.error === "string" ? body.error : fallback;
}

/** Puts a label on the message or takes it off. The mail stays where it is. */
export async function setConversationLabel(messageId: string, labelId: string, applied: boolean): Promise<LabelChip[]> {
	const response = await authFetch("/api/messages/labels", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			messageIds: [messageId],
			add: applied ? [labelId] : [],
			remove: applied ? [] : [labelId],
		}),
	});
	if (!response.ok) throw new Error(await readError(response, "Unable to change the label"));
	window.dispatchEvent(new Event("mailflare:messages-changed"));
	return getConversationLabels(messageId);
}

export async function getConversationLabels(messageId: string): Promise<LabelChip[]> {
	const response = await authFetch(`/api/messages/${encodeURIComponent(messageId)}/thread`, { cache: "no-store" });
	if (!response.ok) return [];
	const data = (await response.json().catch(() => null)) as { messages?: Array<{ labels?: LabelChip[] }> } | null;
	const chips = new Map<string, LabelChip>();
	for (const message of data?.messages ?? []) for (const chip of message.labels ?? []) chips.set(chip.id, chip);
	return [...chips.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Deletes a label. Full access is required; it comes off every message. */
export async function deleteLabel(labelId: string): Promise<void> {
	const response = await authFetch(`/api/labels/${encodeURIComponent(labelId)}`, { method: "DELETE" });
	if (!response.ok) throw new Error(await readError(response, "Unable to delete the label"));
	invalidateFolderCache();
	window.dispatchEvent(new Event("mailflare:folders-changed"));
	window.dispatchEvent(new Event("mailflare:messages-changed"));
}

/** The labels on the messages of a conversation, reloaded when one is applied, removed or deleted. */
export function useConversationLabels(messageId: string, enabled: boolean) {
	const [labels, setLabels] = useState<LabelChip[]>([]);
	useEffect(() => {
		if (!enabled) return;
		let cancelled = false;
		const load = () => {
			getConversationLabels(messageId)
				.then((next) => {
					if (!cancelled) setLabels(next);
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
	return { labels, setLabels };
}
