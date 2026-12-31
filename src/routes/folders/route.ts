import { NextResponse } from "next/server";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { getCurrentUser } from "@mailflare/plugin-sdk/host/lib/auth/cookies";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { createFolder, FolderError, listFolders } from "@mailflare/plugin-sdk/host/lib/folders/service";
import type { Folder } from "@mailflare/plugin-sdk/host/lib/folders/types";
import { isMissingColumnError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { getMailboxAccessLevel } from "@mailflare/plugin-sdk/host/lib/mailboxes/access";
import { readJsonObject } from "@mailflare/plugin-sdk/host/lib/http/request";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";

type FolderBody = { mailboxId?: unknown; name?: unknown; parentId?: unknown; color?: unknown } | null;

function folderError(error: unknown): Response {
	if (error instanceof FolderError) {
		return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
	}
	throw error;
}

const invalid = (error: string, code = "invalid_request") => NextResponse.json({ error, code }, { status: 400 });

async function getHandler(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized", code: "unauthorized" }, { status: 401 });
	const mailboxId = new URL(request.url).searchParams.get("mailboxId");
	if (!mailboxId) return NextResponse.json({ folders: [] });

	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, mailboxId);
	if (!access?.canRead) return NextResponse.json({ error: "Mailbox not found", code: "not_found" }, { status: 404 });

	let rows: Folder[] = [];
	try {
		rows = await listFolders(db, mailboxId);
	} catch (error) {
		// The old folders table has no parent_id/sort_order before the migration; an empty list is a soft failure.
		if (!isMissingColumnError(error)) throw error;
	}
	return NextResponse.json({
		folders: rows.map((folder) => ({
			id: folder.id,
			mailboxId: folder.mailboxId,
			name: folder.name,
			color: folder.color,
			parentId: folder.parentId,
			sortOrder: folder.sortOrder,
			createdAt: folder.createdAt,
		})),
	});
}

async function postHandler(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized", code: "unauthorized" }, { status: 401 });
	const body = await readJsonObject<FolderBody>(request);
	if (!body) return invalid("Invalid request body");
	const mailboxId = typeof body.mailboxId === "string" ? body.mailboxId : "";
	if (!mailboxId) return invalid("Mailbox is required");
	if (body.parentId !== undefined && body.parentId !== null && typeof body.parentId !== "string") return invalid("Parent folder is invalid");

	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, mailboxId);
	if (!access?.canManage) return NextResponse.json({ error: "Mailbox not found", code: "not_found" }, { status: 404 });

	try {
		const folder = await createFolder(db, {
			mailboxId,
			userId: access.mailbox.userId,
			name: typeof body.name === "string" ? body.name : "",
			parentId: body.parentId === undefined ? undefined : (body.parentId as string | null),
			color: typeof body.color === "string" ? body.color : undefined,
		});
		return NextResponse.json(folder);
	} catch (error) {
		return folderError(error);
	}
}

export const GET = appGate("app-email", getHandler);
export const POST = appGate("app-email", postHandler);
