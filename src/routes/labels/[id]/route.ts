import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import type { AppDatabase } from "@mailflare/plugin-sdk/host/db";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { labels } from "@mailflare/plugin-sdk/host/db/schema";
import { getCurrentUser } from "@mailflare/plugin-sdk/host/lib/auth/cookies";
import type { SessionUser } from "@mailflare/plugin-sdk/host/lib/auth/types";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { deleteLabel, LabelError, updateLabel } from "@mailflare/plugin-sdk/host/lib/labels/service";
import { getMailboxAccessLevel } from "@mailflare/plugin-sdk/host/lib/mailboxes/access";
import { readJsonObject } from "@mailflare/plugin-sdk/host/lib/http/request";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";

type LabelPatchBody = { name?: unknown; color?: unknown; keyword?: unknown; sortOrder?: unknown } | null;
type RouteContext = { params: Promise<{ id: string }> };

function labelError(error: unknown): Response {
	if (error instanceof LabelError) {
		return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
	}
	throw error;
}

async function loadManagedLabel(db: AppDatabase, user: SessionUser, id: string) {
	const [label] = await db.select().from(labels).where(eq(labels.id, id)).limit(1);
	if (!label) return null;
	const access = await getMailboxAccessLevel(db, user, label.mailboxId);
	if (!access?.canManage) return null;
	return label;
}

async function patchHandler(request: Request, context: RouteContext) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized", code: "unauthorized" }, { status: 401 });
	const { id } = await context.params;
	const body = await readJsonObject<LabelPatchBody>(request);
	if (!body) return NextResponse.json({ error: "Invalid request body", code: "invalid_request" }, { status: 400 });

	const db = getDb(env);
	const label = await loadManagedLabel(db, user, id);
	if (!label) return NextResponse.json({ error: "Label not found", code: "not_found" }, { status: 404 });

	const patch: { name?: string; color?: string; keyword?: string; sortOrder?: number } = {};
	if (body.name !== undefined) {
		if (typeof body.name !== "string") return NextResponse.json({ error: "Label name is required", code: "name_invalid" }, { status: 400 });
		patch.name = body.name;
	}
	if (body.color !== undefined) {
		if (typeof body.color !== "string") return NextResponse.json({ error: "Invalid label color", code: "name_invalid" }, { status: 400 });
		patch.color = body.color;
	}
	if (body.keyword !== undefined) {
		if (typeof body.keyword !== "string") return NextResponse.json({ error: "Label keyword is required", code: "name_invalid" }, { status: 400 });
		patch.keyword = body.keyword;
	}
	if (body.sortOrder !== undefined) {
		const sortOrder = Number(body.sortOrder);
		if (!Number.isFinite(sortOrder)) return NextResponse.json({ error: "Invalid label order", code: "name_invalid" }, { status: 400 });
		patch.sortOrder = sortOrder;
	}

	try {
		return NextResponse.json(await updateLabel(db, id, patch));
	} catch (error) {
		return labelError(error);
	}
}

async function deleteHandler(request: Request, context: RouteContext) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized", code: "unauthorized" }, { status: 401 });
	const { id } = await context.params;
	const db = getDb(env);
	const label = await loadManagedLabel(db, user, id);
	if (!label) return NextResponse.json({ error: "Label not found", code: "not_found" }, { status: 404 });

	try {
		const result = await deleteLabel(db, id);
		return NextResponse.json({ ok: true, id, ...result });
	} catch (error) {
		return labelError(error);
	}
}

export const PATCH = appGate("app-email", patchHandler);
export const DELETE = appGate("app-email", deleteHandler);
