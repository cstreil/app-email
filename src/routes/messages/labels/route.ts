import { NextResponse } from "next/server";
import { getCurrentUser } from "@mailflare/plugin-sdk/host/lib/auth/cookies";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { applyMessageActionForUser, MessageActionError } from "@mailflare/plugin-sdk/host/lib/messages/actions/service";
import { readJsonObject } from "@mailflare/plugin-sdk/host/lib/http/request";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";

const MAX_LABEL_MESSAGES = 100;

type Body = { messageIds?: unknown; add?: unknown; remove?: unknown } | null;

const ids = (value: unknown): string[] =>
	Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0))] : [];

/** Adds and removes labels on up to 100 messages; nothing moves and the record carries undo data. */
async function postHandler(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const body = await readJsonObject<Body>(request);
	if (!body) return NextResponse.json({ error: "Invalid request body", code: "invalid_request" }, { status: 400 });
	const messageIds = ids(body.messageIds);
	const add = ids(body.add);
	const remove = ids(body.remove);
	if (messageIds.length === 0 || messageIds.length > MAX_LABEL_MESSAGES) {
		return NextResponse.json({ error: `Choose 1 to ${MAX_LABEL_MESSAGES} messages`, code: "invalid_request" }, { status: 400 });
	}
	if (add.length === 0 && remove.length === 0) {
		return NextResponse.json({ error: "Label is required", code: "invalid_request" }, { status: 400 });
	}

	try {
		return NextResponse.json(await applyMessageActionForUser(env, user, { action: "label", messageIds, add, remove }));
	} catch (error) {
		if (error instanceof MessageActionError) {
			return NextResponse.json({ error: error.message }, { status: error.status });
		}
		throw error;
	}
}

export const POST = appGate("app-email", postHandler);
