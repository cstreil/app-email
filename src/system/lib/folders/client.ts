"use client";

import { authFetch } from "@mailflare/plugin-sdk/host/lib/auth/client";
import { getMailboxFolders, invalidateFolderCache } from "@mailflare/plugin-sdk/host/lib/folders/client";

export type MailFolder = {
	id: string;
	mailboxId: string;
	name: string;
	color: string;
	parentId: string | null;
	sortOrder: number;
};

export type FolderError = { message: string; code?: string };

type ErrorBody = { error?: unknown; code?: unknown };

function errorFrom(body: unknown, fallback: string): FolderError {
	if (body && typeof body === "object") {
		const record = body as ErrorBody;
		return {
			message: typeof record.error === "string" ? record.error : fallback,
			code: typeof record.code === "string" ? record.code : undefined,
		};
	}
	return { message: fallback };
}

export class FolderRequestError extends Error {
	constructor(message: string, readonly code?: string) {
		super(message);
		this.name = "FolderRequestError";
	}
}

export async function fetchFolders(mailboxId: string): Promise<MailFolder[]> {
	const data = await getMailboxFolders<{ folders?: MailFolder[] }>(mailboxId);
	return data.folders ?? [];
}

export async function createFolder(mailboxId: string, input: { name: string; parentId?: string | null; color?: string }): Promise<MailFolder> {
	const response = await authFetch("/api/folders", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ mailboxId, name: input.name, parentId: input.parentId ?? null, ...(input.color ? { color: input.color } : {}) }),
	});
	const data = (await response.json().catch(() => null)) as unknown;
	if (!response.ok || !data || typeof data !== "object" || !("id" in data) || typeof data.id !== "string") {
		const error = errorFrom(data, "Unable to create the folder");
		throw new FolderRequestError(error.message, error.code);
	}
	const folder = data as MailFolder;
	invalidateFolderCache();
	window.dispatchEvent(new Event("mailflare:folders-changed"));
	return folder;
}

export async function updateFolder(id: string, patch: { name?: string; parentId?: string | null; color?: string; sortOrder?: number }): Promise<MailFolder> {
	const response = await authFetch(`/api/folders/${encodeURIComponent(id)}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(patch),
	});
	const data = (await response.json().catch(() => null)) as unknown;
	if (!response.ok || !data || typeof data !== "object" || !("id" in data) || typeof data.id !== "string") {
		const error = errorFrom(data, "Unable to update the folder");
		throw new FolderRequestError(error.message, error.code);
	}
	const folder = data as MailFolder;
	invalidateFolderCache();
	window.dispatchEvent(new Event("mailflare:folders-changed"));
	return folder;
}

export async function deleteFolder(id: string, mailTo: "archive" | "trash"): Promise<{ deleted: string[]; moved: number; rules: number; disabled: number }> {
	const response = await authFetch(`/api/folders/${encodeURIComponent(id)}`, {
		method: "DELETE",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ mailTo }),
	});
	const data = (await response.json().catch(() => null)) as unknown;
	if (!response.ok || !data || typeof data !== "object") {
		const error = errorFrom(data, "Unable to delete the folder");
		throw new FolderRequestError(error.message, error.code);
	}
	const result = data as { deleted?: string[]; moved?: number; rules?: number; disabled?: number };
	invalidateFolderCache();
	window.dispatchEvent(new Event("mailflare:folders-changed"));
	window.dispatchEvent(new Event("mailflare:messages-changed"));
	return { deleted: result.deleted ?? [], moved: result.moved ?? 0, rules: result.rules ?? 0, disabled: result.disabled ?? 0 };
}
