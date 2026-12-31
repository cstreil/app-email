import { NextResponse } from "next/server";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { requireUser } from "@mailflare/plugin-sdk/host/lib/auth/cookies";
import { sendEmailSchema } from "@mailflare/plugin-sdk/host/lib/validators";
import { sendEmail } from "@mailflare/plugin-sdk/host/lib/email/send";
import { SuppressedRecipientError, suppressedRecipientBody } from "@mailflare/plugin-sdk/host/lib/deliverability/suppression-utils";
import { readOutboundRecipientRefusal, RECIPIENT_REFUSED_CODE } from "@mailflare/plugin-sdk/host/lib/email/outbound-failure";
import { isPastSchedule, parseSendRequest } from "./utils";
import { RequestBodyTooLargeError } from "@mailflare/plugin-sdk/host/lib/http/errors";
import { requestBodyLimit } from "@mailflare/plugin-sdk/host/lib/email/attachment-limits";
import { getOutboundAttachmentMaxMb } from "@mailflare/plugin-sdk/host/lib/email/attachment-policy";
import { getSendErrorStatus } from "@mailflare/plugin-sdk/host/app/api/send/error-utils";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { agentDraftMetadata, messages } from "@mailflare/plugin-sdk/host/db/schema";
import { eq } from "drizzle-orm";
import { loadMessageAttachmentRefs } from "@mailflare/plugin-sdk/host/lib/email/attachments";
import { userOwnsDraft } from "../drafts/utils";
import { getRequestLocale } from "@mailflare/plugin-sdk/host/lib/i18n/server";
import { resolveUploadedRequest } from "@mailflare/plugin-sdk/host/lib/uploads/direct";
import { recordForwardSent } from "@mailflare/plugin-sdk/host/lib/activity/record";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";
import { loadDraftOrigin, type MessageOrigin } from "@mailflare/plugin-sdk/host/lib/email/message-flags";

async function postHandler(request: Request) {
	const env = getEnv();
	const user = await requireUser(env, request);
	let input;
	try {
		const limit = requestBodyLimit(await getOutboundAttachmentMaxMb(env));
		input = await parseSendRequest(await resolveUploadedRequest(env, request, user.id, limit), limit);
	} catch (error) {
		const status = error instanceof RequestBodyTooLargeError ? 413 : 400;
		return NextResponse.json({ error: "Invalid send request" }, { status });
	}
	const { attachments = [], draftId, ...fields } = input;
	const parsed = sendEmailSchema.omit({ attachments: true }).safeParse(fields);
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
	}

	if (isPastSchedule(parsed.data.scheduledAt)) {
		return NextResponse.json({ error: "Scheduled time has already passed" }, { status: 400 });
	}

	let origin: MessageOrigin | null = null;
	// Files already stored on the draft (a forwarded message's attachments) ride
	// along with whatever the composer uploaded in this request.
	if (draftId) {
		const db = getDb(env);
		const [draft] = await db.select().from(messages).where(eq(messages.id, draftId)).limit(1);
		if (!userOwnsDraft(draft, user.id)) {
			return NextResponse.json({ error: "Draft not found" }, { status: 404 });
		}
		const [agent] = await db.select({ draftId: agentDraftMetadata.draftId }).from(agentDraftMetadata).where(eq(agentDraftMetadata.draftId, draftId)).limit(1);
		if (agent) return NextResponse.json({ error: "Review and confirm this AI draft before sending" }, { status: 409 });
		attachments.push(...(await loadMessageAttachmentRefs(env, draftId)));
		try {
			origin = await loadDraftOrigin(db, draftId);
		} catch (error) {
			console.error("Draft origin lookup failed", error);
		}
	}

	try {
		const result = await sendEmail(env, {
			userId: user.id,
			...parsed.data,
			attachments,
			origin,
			publicOrigin: new URL(request.url).origin,
			locale: await getRequestLocale(),
		});
		if (draftId) await recordForwardSent(env, draftId, { actorUserId: user.id });
		return NextResponse.json(result);
	} catch (err) {
		if (err instanceof SuppressedRecipientError) return NextResponse.json(suppressedRecipientBody(err), { status: 422 });
		const refusal = readOutboundRecipientRefusal(err);
		if (refusal) return NextResponse.json({ error: refusal.message, code: RECIPIENT_REFUSED_CODE, addresses: refusal.addresses }, { status: 422 });
		const message = err instanceof Error ? err.message : "Send failed";
		return NextResponse.json({ error: message }, { status: getSendErrorStatus(message) });
	}
}

export const POST = appGate("app-email", postHandler);
