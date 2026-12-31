import { NextResponse } from "next/server";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { getCurrentUser } from "@mailflare/plugin-sdk/host/lib/auth/cookies";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { createLabel, LabelError, listLabels } from "@mailflare/plugin-sdk/host/lib/labels/service";
import type { Label } from "@mailflare/plugin-sdk/host/lib/labels/types";
import { isMissingTableError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { getMailboxAccessLevel } from "@mailflare/plugin-sdk/host/lib/mailboxes/access";
import { readJsonObject } from "@mailflare/plugin-sdk/host/lib/http/request";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";

type LabelBody = { mailboxId?: unknown; name?: unknown; color?: unknown; keyword?: unknown } | null;

function labelError(error: unknown): Response {
	if (error instanceof LabelError) {
		return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
	}
	throw error;
}

const labelView = (label: {
	id: string;
	mailboxId: string;
	name: string;
	color: string;
	keyword: string;
	sortOrder: number;
}) => ({
	id: label.id,
	mailboxId: label.mailboxId,
	name: label.name,
	color: label.color,
	keyword: label.keyword,
	sortOrder: label.sortOrder,
});

async function getHandler(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized", code: "unauthorized" }, { status: 401 });
	const mailboxId = new URL(request.url).searchParams.get("mailboxId");
	if (!mailboxId) return NextResponse.json({ labels: [] });

	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, mailboxId);
	if (!access?.canRead) return NextResponse.json({ error: "Mailbox not found", code: "not_found" }, { status: 404 });

	let rows: Label[] = [];
	try {
		rows = await listLabels(db, mailboxId);
	} catch (error) {
		// No labels table before the migration; the list is empty until it runs.
		if (!isMissingTableError(error)) throw error;
	}
	return NextResponse.json({ labels: rows.map(labelView) });
}

async function postHandler(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized", code: "unauthorized" }, { status: 401 });
	const body = await readJsonObject<LabelBody>(request);
	if (!body) return NextResponse.json({ error: "Invalid request body", code: "invalid_request" }, { status: 400 });
	const mailboxId = typeof body.mailboxId === "string" ? body.mailboxId : "";
	if (!mailboxId) return NextResponse.json({ error: "Mailbox is required", code: "invalid_request" }, { status: 400 });

	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, mailboxId);
	if (!access?.canManage) return NextResponse.json({ error: "Mailbox not found", code: "not_found" }, { status: 404 });

	try {
		const label = await createLabel(db, {
			mailboxId,
			userId: access.mailbox.userId,
			name: typeof body.name === "string" ? body.name : "",
			color: typeof body.color === "string" ? body.color : undefined,
			keyword: typeof body.keyword === "string" ? body.keyword : undefined,
		});
		return NextResponse.json(labelView(label));
	} catch (error) {
		return labelError(error);
	}
}

export const GET = appGate("app-email", getHandler);
export const POST = appGate("app-email", postHandler);
