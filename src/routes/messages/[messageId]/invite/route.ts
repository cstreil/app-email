import { and, eq, or } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { calendarEvents, messages } from "@mailflare/plugin-sdk/host/db/schema";
import { getCurrentUser } from "@mailflare/plugin-sdk/host/lib/auth/cookies";
import { authorizeCalendarRequest, calendarAccessError, calendarKeyCanSendInvitations } from "@mailflare/plugin-sdk/host/lib/calendar/api-auth";
import type { ApiAuthResult } from "@mailflare/plugin-sdk/host/lib/api/key-auth-types";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { buildCounterIcs, buildReplyIcs, buildReplyText, parseCounterProposal, parseInvite, type InviteResponse, type ParsedInvite } from "@mailflare/plugin-sdk/host/lib/calendar/invite";
import { findInviteAttachment, MAX_INVITE_BYTES } from "@mailflare/plugin-sdk/host/lib/calendar/invite-attachment";
import { addExcludedOccurrence, normalizeInviteSender, planInviteAnswer, senderMayChangeInviteEvent, singleCalendarAddress } from "@mailflare/plugin-sdk/host/lib/calendar/invite-rules";
import { findEventByUid, inviteEventId, inviteEventValues, listOwnAddresses, recipientInviteTimeZone, storedOrganizer, upsertEventOverride } from "@mailflare/plugin-sdk/host/lib/calendar/invite-store";
import { hasValidSessionMutationOrigin } from "@mailflare/plugin-sdk/host/lib/auth/origin";
import { getEmailAddress, splitEmailAddressList } from "@mailflare/plugin-sdk/host/lib/email/address";
import { getAttachmentForUser, listMessageAttachments } from "@mailflare/plugin-sdk/host/lib/email/attachments";
import { sendEmail } from "@mailflare/plugin-sdk/host/lib/email/send";
import { readCloudflareAuthentication, readSesAuthentication } from "@mailflare/plugin-sdk/host/lib/email/provider-trace";
import { getMailboxAccessLevel } from "@mailflare/plugin-sdk/host/lib/mailboxes/access";
import { listMailboxReceivingProviders } from "@mailflare/plugin-sdk/host/lib/mailboxes/domain-addresses";
import { isOffWorkers } from "@mailflare/plugin-sdk/host/lib/runtime";
import { getRequestTimeZone } from "@mailflare/plugin-sdk/host/lib/time/utils";
import type { InviteRouteParams } from "./types";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";

type CurrentUser = NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;

/** `unreadable` means a calendar file exists but could not be read; the routes answer that with a 422, never a 500. */
async function loadInvite(env: CloudflareEnv, user: CurrentUser, messageId: string, timeZone: string | (() => Promise<string>)): Promise<{ invite: ParsedInvite | null; unreadable: boolean }> {
	const attachments = await listMessageAttachments(env, messageId);
	const candidate = findInviteAttachment(attachments);
	if (!candidate || candidate.size > MAX_INVITE_BYTES) return { invite: null, unreadable: false };
	// Only an actual invitation needs the recipient's zone; a quick prefetch for a normal message stops above.
	const [result, zone] = await Promise.all([
		getAttachmentForUser(env, user, messageId, candidate.id),
		typeof timeZone === "function" ? timeZone() : Promise.resolve(timeZone),
	]);
	if (!result) return { invite: null, unreadable: false };
	try {
		const invite = parseInvite(await result.object.text(), { timeZone: zone });
		return { invite, unreadable: !invite };
	} catch (error) {
		console.error(`Invitation in ${messageId} could not be read`, error);
		return { invite: null, unreadable: true };
	}
}

/** The same zone the inbound path uses; the browser's zone only when the account and calendar give none. */
async function inviteZone(db: ReturnType<typeof getDb>, request: Request, user: CurrentUser): Promise<string> {
	return (await recipientInviteTimeZone(db, user.id)) ?? getRequestTimeZone(request, user.timeZone);
}

const UNREADABLE = { error: "This invitation could not be read" };

/** The receiving side's DMARC verdict for an invitation message, from spam analysis or its provider trace. */
async function messageDmarc(env: CloudflareEnv, db: ReturnType<typeof getDb>, message: typeof messages.$inferSelect): Promise<"pass" | "fail" | undefined> {
	let signalResult: "pass" | "fail" | undefined;
	try {
		const signals = JSON.parse(message.spamSignals || "[]") as { id?: unknown }[];
		if (signals.some((signal) => signal.id === "dmarc_failed")) signalResult = "fail";
		else if (signals.some((signal) => signal.id === "dmarc_passed")) signalResult = "pass";
	} catch { /* no signals */ }
	if (signalResult === "fail") return "fail";
	if (!message.rawR2Key?.startsWith("inbound/") || !message.mailboxId) return signalResult;
	const providers = await listMailboxReceivingProviders(db, [message.mailboxId]);
	const receivedByWorker = !isOffWorkers(env) && providers.length > 0 && providers.every((provider) => provider === "cloudflare");
	const receivedBySes = providers.length > 0 && providers.every((provider) => provider === "ses" || provider === "resend");
	if (!receivedByWorker && !receivedBySes) return signalResult;
	const object = await env.BUCKET?.get(message.rawR2Key, { range: { offset: 0, length: 64 * 1024 } });
	if (!object) return signalResult;
	const raw = await object.arrayBuffer();
	const fromAddress = getEmailAddress(message.fromAddr);
	const authentication = (receivedBySes ? readSesAuthentication(raw, fromAddress) : null)
		?? (receivedByWorker ? readCloudflareAuthentication(raw, fromAddress) : null);
	const status = authentication?.dmarc?.status?.toLowerCase();
	return status === "pass" || status === "fail" ? status : signalResult;
}

/**
 * Who is answering: the dashboard session, or an API key with the calendar scope (read to look, write to
 * answer) that may also read the message's mailbox. A key needs the `send` scope for that mailbox before the
 * reply goes out, as for invitations the calendar API sends.
 */
async function inviteCaller(env: CloudflareEnv, request: Request, messageId: string, scope: "calendar:read" | "calendar:write"):
	Promise<{ user: CurrentUser; key: ApiAuthResult | null; error: null } | { user: null; key: null; error: NextResponse }> {
	const authorization = request.headers.get("Authorization") ?? "";
	if (!authorization.startsWith("Bearer ep_") && !authorization.startsWith("Basic ")) {
		const user = await getCurrentUser(env, request);
		if (!user) return { user: null, key: null, error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
		const denied = calendarAccessError(user);
		return denied ? { user: null, key: null, error: denied } : { user, key: null, error: null };
	}
	const { user, key, error } = await authorizeCalendarRequest(env, request, scope);
	if (error || !user || !key) return { user: null, key: null, error: error ?? NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
	const [row] = await getDb(env).select({ mailboxId: messages.mailboxId }).from(messages).where(eq(messages.id, messageId)).limit(1);
	if (!row?.mailboxId || (key.mailboxIds !== null && !key.mailboxIds.includes(row.mailboxId))) {
		return { user: null, key: null, error: NextResponse.json({ error: "Message not found" }, { status: 404 }) };
	}
	return { user: user as CurrentUser, key, error: null };
}

async function getHandler(request: Request, { params }: InviteRouteParams) {
	const env = getEnv();
	const { messageId } = await params;
	const { user, error } = await inviteCaller(env, request, messageId, "calendar:read");
	if (error) return error;
	const db = getDb(env);
	const { invite, unreadable } = await loadInvite(env, user, messageId, () => inviteZone(db, request, user));
	if (unreadable) return NextResponse.json({ invite: null, ...UNREADABLE }, { status: 422 });
	if (!invite) return NextResponse.json({ invite: null });
	const found = await findEventByUid(db, user.id, invite.uid);
	const existing = found?.event ?? null;
	// The answer is kept on the message so it survives a decline, which removes the event from the calendar.
	const [stored] = await db.select({ inviteResponse: messages.inviteResponse }).from(messages).where(eq(messages.id, messageId)).limit(1);
	const saved = stored?.inviteResponse ?? existing?.responseStatus ?? null;
	const response = saved === "accepted" || saved === "tentative" || saved === "declined" ? saved : null;
	// The message row carries no answer timestamp, so the receipt time is the event's update; a decline
	// removes the event and reports null, and the card falls back to its own timestamp then.
	return NextResponse.json({ invite, eventId: existing?.id ?? null, response, canRespond: invite.method === "REQUEST" || invite.method === "PUBLISH", answeredAt: existing?.updatedAt ? new Date(existing.updatedAt).toISOString() : null });
}

async function postHandler(request: Request, { params }: InviteRouteParams) {
	const env = getEnv();
	const { messageId } = await params;
	const { user, key, error } = await inviteCaller(env, request, messageId, "calendar:write");
	if (error) return error;
	if (!key && !hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const body = await request.json().catch(() => ({})) as { response?: InviteResponse; sendReply?: boolean; note?: string; action?: string; startsAt?: string; endsAt?: string; rsvp?: InviteResponse };
	const isCounter = body.action === "counter";
	let response: InviteResponse;
	let proposal: { startsAt: Date; endsAt: Date } | null = null;
	if (isCounter) {
		proposal = parseCounterProposal(body.startsAt, body.endsAt);
		if (!proposal) return NextResponse.json({ error: "Choose a valid proposed start and end" }, { status: 400 });
		response = body.rsvp ?? "tentative";
		if (response !== "accepted" && response !== "tentative" && response !== "declined") return NextResponse.json({ error: "Choose accept, maybe or decline" }, { status: 400 });
	} else {
		const legacy = body.response;
		if (legacy !== "accepted" && legacy !== "tentative" && legacy !== "declined") return NextResponse.json({ error: "Choose accept, maybe or decline" }, { status: 400 });
		response = legacy;
	}
	if (body.note !== undefined && typeof body.note !== "string") return NextResponse.json({ error: "Note must be a string" }, { status: 400 });
	const sendReply = body.sendReply !== false;
	const db = getDb(env);
	// Stored on the event below, so the next inbound update of an all-day or floating invitation finds the same zone.
	const userZone = await inviteZone(db, request, user);
	const { invite, unreadable } = await loadInvite(env, user, messageId, userZone);
	if (unreadable) return NextResponse.json(UNREADABLE, { status: 422 });
	if (!invite) return NextResponse.json({ error: "This message has no readable invitation" }, { status: 404 });
	if (isCounter && invite.method !== "REQUEST") return NextResponse.json({ error: "A new time can only be proposed for an invitation request" }, { status: 400 });
	if (!isCounter && invite.method !== "REQUEST" && invite.method !== "CANCEL" && invite.method !== "PUBLISH") return NextResponse.json({ error: "This message is a reply, not an invitation" }, { status: 400 });
	const [message] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1);
	if (!message) return NextResponse.json({ error: "Message not found" }, { status: 404 });

	const dmarc = await messageDmarc(env, db, message);
	if (dmarc === "fail") return NextResponse.json({ error: "This invitation failed sender authentication" }, { status: 409 });
	const found = await findEventByUid(db, user.id, invite.uid);
	const existing = found?.event ?? null;
	const id = existing?.id ?? await inviteEventId(user.id, invite.uid);
	const where = and(eq(calendarEvents.id, id), eq(calendarEvents.userId, user.id));
	const sender = normalizeInviteSender(message.fromAddr);
	// An event already on the calendar can only be changed by a message from whoever created it, by the
	// stored organizer or by the Apple relay whose ORGANIZER matches and whose DMARC passed.
	if (found) {
		const ownAddresses = await listOwnAddresses(db, user.id);
		const actor = storedOrganizer(found.event, found.body, ownAddresses);
		// A message with neither raw bytes nor spam analysis is legacy or seeded data: keep the old user-click
		// behaviour. Newly received mail always has one of the two, so a relay still needs a passing result there.
		const dmarcPassed = dmarc === "pass" || (!message.rawR2Key && !message.spamSignals);
		if (!senderMayChangeInviteEvent({
			sender: message.fromAddr, messageOrganizer: invite.organizer, dmarcPassed,
			inviteSender: found.event.inviteSender, organizer: actor.organizer, organizerIsUser: actor.organizerIsUser,
			ownAddresses: [...ownAddresses],
		})) return NextResponse.json({ error: "This invitation does not come from the sender of the existing event" }, { status: 409 });
	}
	const plan = planInviteAnswer(invite, response, existing);
	let eventId: string | null = null;
	if (plan.action === "delete") {
		// A CalDAV master's override rows hang off dav_object_id, not a foreign key, so remove them with it.
		if (found && (found.body !== null || found.event.davObjectId === found.event.id)) {
			await db.delete(calendarEvents).where(and(eq(calendarEvents.userId, user.id), or(eq(calendarEvents.id, id), eq(calendarEvents.davObjectId, id))));
		} else {
			await db.delete(calendarEvents).where(where);
		}
	} else if (plan.action === "exclude" && existing) {
		await db.update(calendarEvents).set({ excludedOccurrences: addExcludedOccurrence(existing.excludedOccurrences, plan.occurrence), inviteSender: existing.inviteSender || sender, updatedAt: new Date() }).where(where);
		eventId = existing.id;
	} else if (plan.action === "none") {
		eventId = existing?.id ?? null;
	} else if (plan.action === "status" && existing) {
		// The calendar already holds a newer revision of this invitation; record the answer without reverting it.
		await db.update(calendarEvents).set({ responseStatus: response, inviteSender: existing.inviteSender || sender, timeZone: existing.timeZone ?? userZone, updatedAt: new Date() }).where(where);
		eventId = existing.id;
	} else if (plan.action === "upsert-override" && existing) {
		// Answering one occurrence of a series edits only that occurrence; the series row keeps its times and
		// revision. Never touches tombstones: those live only in the automatic inbound path.
		await upsertEventOverride(db, existing.id, { occurrenceMs: plan.occurrence.getTime(), startsAt: invite.startsAt, endsAt: invite.endsAt });
		await db.update(calendarEvents).set({ inviteSender: existing.inviteSender || sender, timeZone: existing.timeZone ?? userZone, updatedAt: new Date() }).where(where);
		eventId = existing.id;
	} else {
		const values = {
			...inviteEventValues(invite, invite.timeZone ?? userZone, existing?.excludedOccurrences),
			responseStatus: response, inviteMessageId: messageId, inviteSender: existing?.inviteSender || sender,
		};
		// The colour is chosen only when the row is created, so one the user changed is kept.
		// The reminder is written once on insert, and on update only when the row has none.
		const insertValues = invite.alarmMinutes != null ? { ...values, reminderMinutes: invite.alarmMinutes } : values;
		const updateValues = existing?.reminderMinutes == null ? insertValues : values;
		await db.insert(calendarEvents).values({ id, userId: user.id, mailboxId: message.mailboxId, color: response === "tentative" ? "#7c3aed" : "#2563eb", ...insertValues }).onConflictDoUpdate({ target: calendarEvents.id, set: updateValues });
		eventId = id;
	}

	// The answer on the message is shared with everyone on the mailbox, so a read-only delegate does not set it.
	if (message.mailboxId && (await getMailboxAccessLevel(db, user, message.mailboxId))?.canSendOnBehalf) {
		await db.update(messages).set({ inviteResponse: response }).where(eq(messages.id, messageId));
	}

	let replySent = false;
	// RFC 6047 section 2.3: the reply goes to the ORGANIZER property of the invitation, on any domain
	// (iCloud uses an @imip.me.com relay), never to the message sender or Reply-To as a fallback.
	const replyTo = singleCalendarAddress(invite.organizer);
	const invited = new Map<string, string>();
	for (const attendee of invite.attendees) {
		const key = normalizeInviteSender(attendee.email);
		if (key && !invited.has(key)) invited.set(key, attendee.email);
	}
	const candidates: string[] = [];
	for (const entry of [...splitEmailAddressList(message.toAddr), ...splitEmailAddressList(message.ccAddr ?? "")]) {
		const address = getEmailAddress(entry).trim();
		const exact = invited.get(address.toLowerCase());
		if (exact && !candidates.some((candidate) => candidate.toLowerCase() === exact.toLowerCase())) candidates.push(exact);
	}
	if (sendReply && invite.method === "REQUEST" && message.mailboxId && replyTo && calendarKeyCanSendInvitations(key, message.mailboxId)) {
		if (isCounter && !proposal) return NextResponse.json({ error: "Choose a valid proposed start and end" }, { status: 400 });
		const counterProposal = isCounter ? proposal : null;
		const verb = counterProposal ? "New time proposed" : { accepted: "Accepted", tentative: "Tentatively accepted", declined: "Declined" }[response];
		const subject = `${verb}: ${invite.title}`.replace(/\s+/g, " ").trim();
		let lastError: unknown = null;
		for (const from of candidates) {
			try {
				const text = counterProposal
					? `${buildReplyText(from, "proposed a new time for", invite.title, body.note)}\n\nProposed time: ${counterProposal.startsAt.toISOString()} - ${counterProposal.endsAt.toISOString()}`
					: buildReplyText(from, verb.toLowerCase(), invite.title, body.note);
				const ics = counterProposal
					? buildCounterIcs(invite, from, counterProposal, typeof body.note === "string" && body.note.trim() ? { message: body.note } : undefined)
					: buildReplyIcs(invite, from, response);
				await sendEmail(env, {
					userId: user.id, mailboxId: message.mailboxId, from, to: [replyTo],
					subject, text,
					inReplyTo: message.providerMessageId,
					references: message.providerMessageId ? [message.providerMessageId] : undefined,
					threadId: message.threadId,
					attachments: [{ filename: counterProposal ? "counter.ics" : "reply.ics", type: `text/calendar; method=${counterProposal ? "COUNTER" : "REPLY"}; charset=utf-8`, content: new TextEncoder().encode(ics).buffer as ArrayBuffer }],
				});
				replySent = true;
				break;
			} catch (error) {
				// This address may not be one the user can send from; try the next invited address.
				lastError = error;
			}
		}
		if (!replySent && candidates.length) console.error(`Invitation reply for ${messageId} failed from every invited address`, lastError);
	}
	return NextResponse.json({ ok: true, eventId, replySent });
}

export const GET = appGate("app-email", getHandler);
export const POST = appGate("app-email", postHandler);
