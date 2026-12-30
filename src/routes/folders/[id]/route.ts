import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import type { AppDatabase } from "@mailflare/plugin-sdk/host/db";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { folders } from "@mailflare/plugin-sdk/host/db/schema";
import { getCurrentUser } from "@mailflare/plugin-sdk/host/lib/auth/cookies";
import type { SessionUser } from "@mailflare/plugin-sdk/host/lib/auth/types";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { deleteFolder, FolderError, updateFolder } from "@mailflare/plugin-sdk/host/lib/folders/service";
import { getMailboxAccessLevel } from "@mailflare/plugin-sdk/host/lib/mailboxes/access";
import { readJsonObject } from "@mailflare/plugin-sdk/host/lib/http/request";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";

type FolderPatchBody = { name?: unknown; parentId?: unknown; color?: unknown; sortOrder?: unknown } | null;
type FolderDeleteBody = { mailTo?: unknown } | null;
type RouteContext = { params: Promise<{ id: string }> };

function folderError(error: unknown): Response {
	if (error instanceof FolderError) {
		return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
	}
	throw error;
}

async function loadManagedFolder(db: AppDatabase, user: SessionUser, id: string) {
	const [folder] = await db.select().from(folders).where(eq(folders.id, id)).limit(1);
	if (!folder) return null;
	const access = await getMailboxAccessLevel(db, user, folder.mailboxId);
	if (!access?.canManage) return null;
	return folder;
}

async function patchHandler(request: Request, context: RouteContext) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized", code: "unauthorized" }, { status: 401 });
	const { id } = await context.params;
	const body = await readJsonObject<FolderPatchBody>(request);
	if (!body) return NextResponse.json({ error: "Invalid request body", code: "invalid_request" }, { status: 400 });

	const db = getDb(env);
	const folder = await loadManagedFolder(db, user, id);
	if (!folder) return NextResponse.json({ error: "Folder not found", code: "not_found" }, { status: 404 });

	const patch: { name?: string; parentId?: string | null; color?: string; sortOrder?: number } = {};
	if (body.name !== undefined) {
		if (typeof body.name !== "string") return NextResponse.json({ error: "Folder name is required", code: "name_invalid" }, { status: 400 });
		patch.name = body.name;
	}
	if (body.parentId !== undefined) {
		if (body.parentId !== null && typeof body.parentId !== "string") {
			return NextResponse.json({ error: "Parent folder is invalid", code: "name_invalid" }, { status: 400 });
		}
		patch.parentId = body.parentId as string | null;
	}
	if (body.color !== undefined) {
		if (typeof body.color !== "string") return NextResponse.json({ error: "Invalid folder color", code: "name_invalid" }, { status: 400 });
		patch.color = body.color;
	}
	if (body.sortOrder !== undefined) {
		const sortOrder = Number(body.sortOrder);
		if (!Number.isFinite(sortOrder)) return NextResponse.json({ error: "Invalid folder order", code: "name_invalid" }, { status: 400 });
		patch.sortOrder = sortOrder;
	}

	try {
		return NextResponse.json(await updateFolder(db, id, patch));
	} catch (error) {
		return folderError(error);
	}
}

async function deleteHandler(request: Request, context: RouteContext) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized", code: "unauthorized" }, { status: 401 });
	const { id } = await context.params;
	const body = await readJsonObject<FolderDeleteBody>(request);
	const mailTo = body?.mailTo === undefined ? "archive" : body.mailTo;
	if (mailTo !== "archive" && mailTo !== "trash") {
		return NextResponse.json({ error: 'mailTo must be "archive" or "trash"', code: "invalid_request" }, { status: 400 });
	}

	const db = getDb(env);
	const folder = await loadManagedFolder(db, user, id);
	if (!folder) return NextResponse.json({ error: "Folder not found", code: "not_found" }, { status: 404 });

	try {
		const result = await deleteFolder(db, id, { mailTo });
		return NextResponse.json({ ok: true, id, ...result });
	} catch (error) {
		return folderError(error);
	}
}

export const PATCH = appGate("app-email", patchHandler);
export const DELETE = appGate("app-email", deleteHandler);
