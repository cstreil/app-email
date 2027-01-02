import { and, eq, or } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { calendarEvents, calendarOccurrenceResponses, davCalendarObjects, messages } from "@mailflare/plugin-sdk/host/db/schema";
import { getCurrentUser } from "@mailflare/plugin-sdk/host/lib/auth/cookies";
import { authorizeCalendarRequest, calendarAccessError, calendarKeyCanSendInvitations } from "@mailflare/plugin-sdk/host/lib/calendar/api-auth";
import type { ApiAuthResult } from "@mailflare/plugin-sdk/host/lib/api/key-auth-types";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { buildCounterIcs, buildReplyMail, buildReplyText, parseCounterProposal, parseInvite, type InviteResponse, type ParsedInvite } from "@mailflare/plugin-sdk/host/lib/calendar/invite";
import { answerICloudInvitation, dmarcDomainFromDetail, extractICloudInvitationLink, icloudReplyLinkFor, isAppleAuthenticatedSender, isICloudOrganizer, maskICloudSecret, parseStoredInviteAnswer, storedInviteAnswer, type ICloudReplyOutcome } from "@mailflare/plugin-sdk/host/lib/calendar/icloud-reply";
import { findInviteAttachment, MAX_INVITE_BYTES } from "@mailflare/plugin-sdk/host/lib/calendar/invite-attachment";
import { addExcludedOccurrence, normalizeInviteSender, planInviteAnswer, senderMayChangeInviteEvent, singleCalendarAddress } from "@mailflare/plugin-sdk/host/lib/calendar/invite-rules";
import { deleteEventOverride, findEventByUid, inviteEventId, inviteEventValues, listOwnAddresses, recipientInviteTimeZone, storedOrganizer, upsertEventOverride } from "@mailflare/plugin-sdk/host/lib/calendar/invite-store";
import { buildParticipantsJson, calendarSchemaReady, ensureCalendarUidsForUser } from "@mailflare/plugin-sdk/host/lib/calendar/uid";
import { insertCalendarEvent, updateCalendarEvent } from "@mailflare/plugin-sdk/host/lib/calendar/write-service";
import { hasValidSessionMutationOrigin } from "@mailflare/plugin-sdk/host/lib/auth/origin";
import { getEmailAddress, splitEmailAddressList } from "@mailflare/plugin-sdk/host/lib/email/address";
import { getAttachmentForUser, listMessageAttachments } from "@mailflare/plugin-sdk/host/lib/email/attachments";
import { parseRawMime } from "@mailflare/plugin-sdk/host/lib/email/parse";
import { sendEmail } from "@mailflare/plugin-sdk/host/lib/email/send";
import { getAuthorizedSenderAddress } from "@mailflare/plugin-sdk/host/lib/email/sender";
import { readCloudflareAuthentication, readSesAuthentication } from "@mailflare/plugin-sdk/host/lib/email/provider-trace";
import { getMailboxAccessLevel } from "@mailflare/plugin-sdk/host/lib/mailboxes/access";
import { listMailboxReceivingProviders } from "@mailflare/plugin-sdk/host/lib/mailboxes/domain-addresses";
import { isOffWorkers } from "@mailflare/plugin-sdk/host/lib/runtime";
import { getRequestTimeZone } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { getRequestLocale } from "@mailflare/plugin-sdk/host/lib/i18n/server";
import type { InviteRouteParams } from "./types";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";

type CurrentUser = NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;

/** `unreadable` means a calendar file exists but could not be read; the routes answer that with a 422, never a 500. */
async function loadInvite(env: CloudflareEnv, user: CurrentUser, messageId: string, timeZone: string | (() => Promise<string>)): Promise<{ invite: ParsedInvite | null; unreadable: boolean; rawText?: string | null }> {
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
		const rawText = await result.object.text();
		const invite = parseInvite(rawText, { timeZone: zone });
		return { invite, unreadable: !invite, rawText };
	} catch (error) {
		console.error(`Invitation in ${messageId} could not be read`, maskICloudSecret(error instanceof Error ? error.message : String(error)));
		return { invite: null, unreadable: true };
	}
}

/** The same zone the inbound path uses; the browser's zone only when the account and calendar give none. */
async function inviteZone(db: ReturnType<typeof getDb>, request: Request, user: CurrentUser): Promise<string> {
	return (await recipientInviteTimeZone(db, user.id)) ?? getRequestTimeZone(request, user.timeZone);
}

const UNREADABLE = { error: "This invitation could not be read" };

/** The receiving side's DMARC verdict and provider trace for an invitation message. */
async function messageAuthentication(
	env: CloudflareEnv,
	db: ReturnType<typeof getDb>,
	message: typeof messages.$inferSelect,
): Promise<{ dmarc: "pass" | "fail" | undefined; signedBy: string | null; dmarcDomain: string | null }> {
	let signalResult: "pass" | "fail" | undefined;
	try {
		const signals = JSON.parse(message.spamSignals || "[]") as { id?: unknown }[];
		if (signals.some((signal) => signal.id === "dmarc_failed")) signalResult = "fail";
		else if (signals.some((signal) => signal.id === "dmarc_passed")) signalResult = "pass";
	} catch { /* no signals */ }
	if (signalResult === "fail") return { dmarc: "fail", signedBy: null, dmarcDomain: null };
	if (!message.rawR2Key?.startsWith("inbound/") || !message.mailboxId) return { dmarc: signalResult, signedBy: null, dmarcDomain: null };
	const providers = await listMailboxReceivingProviders(db, [message.mailboxId]);
	const receivedByWorker = !isOffWorkers(env) && providers.length > 0 && providers.every((provider) => provider === "cloudflare");
	const receivedBySes = providers.length > 0 && providers.every((provider) => provider === "ses" || provider === "resend");
	if (!receivedByWorker && !receivedBySes) return { dmarc: signalResult, signedBy: null, dmarcDomain: null };
	const object = await env.BUCKET?.get(message.rawR2Key, { range: { offset: 0, length: 64 * 1024 } });
	if (!object) return { dmarc: signalResult, signedBy: null, dmarcDomain: null };
	const raw = await object.arrayBuffer();
	const fromAddress = getEmailAddress(message.fromAddr);
	const authentication = (receivedBySes ? readSesAuthentication(raw, fromAddress) : null)
		?? (receivedByWorker ? readCloudflareAuthentication(raw, fromAddress) : null);
	const status = authentication?.dmarc?.status?.toLowerCase();
	return {
		dmarc: status === "pass" || status === "fail" ? status : signalResult,
		signedBy: authentication?.signedBy ?? null,
		dmarcDomain: dmarcDomainFromDetail(authentication?.dmarc?.detail),
	};
}

const RAW_LINK_SCAN_BYTES = 1024 * 1024;

/** The decoded HTML/text of a message, or its raw source as a fallback, for finding Apple's invitation link. */
async function inviteMailBodies(env: CloudflareEnv, message: typeof messages.$inferSelect): Promise<{ html: string | null; text: string | null; raw: string | null }> {
	let html = message.htmlBody;
	let text = message.textBody;
	let raw: string | null = null;
	if (message.rawR2Key) {
		try {
			const object = await env.BUCKET?.get(message.rawR2Key, { range: { offset: 0, length: RAW_LINK_SCAN_BYTES } });
			if (object) {
				const buffer = await object.arrayBuffer();
				raw = new TextDecoder().decode(buffer);
				try {
					const parsed = await parseRawMime(buffer);
					html = parsed.html ?? html;
					text = parsed.text ?? text;
				} catch {
					// A partial or unusual raw message still gets the text scan below.
				}
			}
		} catch (error) {
			console.error(`Invitation mail body for ${message.id} could not be read`, maskICloudSecret(error instanceof Error ? error.message : String(error)));
		}
	}
	return { html, text, raw };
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
		if (denied) return { user: null, key: null, error: denied };
		await ensureCalendarUidsForUser(env, user.id, { token: request });
		return { user, key: null, error: null };
	}
	const { user, key, error } = await authorizeCalendarRequest(env, request, scope);
	if (error || !user || !key) return { user: null, key: null, error: error ?? NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
	const [row] = await getDb(env).select({ mailboxId: messages.mailboxId }).from(messages).where(eq(messages.id, messageId)).limit(1);
	if (!row?.mailboxId || (key.mailboxIds !== null && !key.mailboxIds.includes(row.mailboxId))) {
		return { user: null, key: null, error: NextResponse.json({ error: "Message not found" }, { status: 404 }) };
	}
	await ensureCalendarUidsForUser(env, user.id, { token: request });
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
	const [storedMessage] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1);
	const storedAnswer = parseStoredInviteAnswer(storedMessage?.inviteResponse);
	const saved = storedAnswer?.response ?? existing?.responseStatus ?? null;
	const response = saved === "accepted" || saved === "tentative" || saved === "declined" ? saved : null;
	let appleLink: string | null = null;
	if (storedAnswer?.unconfirmed && !storedAnswer.gone && !storedAnswer.counter && response && storedMessage) {
		const replyTo = singleCalendarAddress(invite.organizer);
		const organizerToken = replyTo ? replyTo.slice(0, replyTo.lastIndexOf("@")) : "";
		if (replyTo && organizerToken && isICloudOrganizer(replyTo)) {
			const link = extractICloudInvitationLink(await inviteMailBodies(env, storedMessage), invite.uid, organizerToken);
			if (link) appleLink = icloudReplyLinkFor(link, response);
		}
	}
	const icloudReply = storedAnswer?.gone ? "gone" : storedAnswer?.unconfirmed ? "unconfirmed" : undefined;
	// The message row carries no answer timestamp, so the receipt time is the event's update; a decline
	// removes the event and reports null, and the card falls back to its own timestamp then.
	return NextResponse.json({
		invite, eventId: existing?.id ?? null, response, canRespond: (invite.method === "REQUEST" || invite.method === "PUBLISH") && !existing?.id.startsWith("ics_"),
		answeredAt: existing?.updatedAt ? new Date(existing.updatedAt).toISOString() : null,
		...(icloudReply ? { icloudReply } : {}),
		...(storedAnswer?.counter ? { icloudCounter: true } : {}),
		...(appleLink ? { appleLink } : {}),
	});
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
	const { invite, unreadable, rawText } = await loadInvite(env, user, messageId, userZone);
	if (unreadable) return NextResponse.json(UNREADABLE, { status: 422 });
	if (!invite) return NextResponse.json({ error: "This message has no readable invitation" }, { status: 404 });
	if (isCounter && invite.method !== "REQUEST") return NextResponse.json({ error: "A new time can only be proposed for an invitation request" }, { status: 400 });
	if (!isCounter && invite.method !== "REQUEST" && invite.method !== "CANCEL" && invite.method !== "PUBLISH") return NextResponse.json({ error: "This message is a reply, not an invitation" }, { status: 400 });
	const [message] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1);
	if (!message) return NextResponse.json({ error: "Message not found" }, { status: 404 });

	const { dmarc, signedBy, dmarcDomain } = await messageAuthentication(env, db, message);
	if (dmarc === "fail") return NextResponse.json({ error: "This invitation failed sender authentication" }, { status: 409 });
	const appleSender = isAppleAuthenticatedSender({ from: message.fromAddr, dmarc, signedBy, dmarcDomain });
	const found = await findEventByUid(db, user.id, invite.uid);
	const existing = found?.event ?? null;
	const id = existing?.id ?? await inviteEventId(user.id, invite.uid);
	const where = and(eq(calendarEvents.id, id), eq(calendarEvents.userId, user.id));
	const sender = normalizeInviteSender(message.fromAddr);
	// An event already on the calendar can only be changed by a message from whoever created it, by the
	// stored organizer or by the Apple relay whose ORGANIZER matches and whose DMARC passed.
	if (found) {
		const ownAddresses = await listOwnAddresses(db, user.id);
		if (found.event.id.startsWith("ics_")) return NextResponse.json({ error: "Imported events cannot be changed by mail" }, { status: 409 });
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
	const schemaReady = await calendarSchemaReady(env);
	const isDavResource = !!found && found.event.davObjectId === found.event.id;
	const organizer = invite.organizer ?? existing?.organizer ?? null;
	const participantsFor = (row: typeof existing) => buildParticipantsJson({
		organizer, organizerName: invite.organizerName, attendees: invite.attendees.map((attendee) => attendee.email),
		attendeeResponses: row?.attendeeResponses ?? null, existing: row?.participants ?? null,
	});
	const rawBody = (eventId: string) => !isDavResource && rawText ? { body: rawText, uid: invite.uid, name: `${eventId}.ics` } : null;
	let occurrenceAnswerGuest: string | null = null;
	const recordOccurrenceAnswer = async (eventId: string): Promise<void> => {
		if (!schemaReady || !invite.recurrenceId || !occurrenceAnswerGuest) return;
		const occurrenceMs = invite.recurrenceId.getTime();
		const now = new Date();
		await db.insert(calendarOccurrenceResponses).values({
			id: `${eventId}_resp_${occurrenceMs}_${occurrenceAnswerGuest}`,
			eventId,
			occurrenceMs,
			guest: occurrenceAnswerGuest,
			status: response,
			updatedAt: now,
		}).onConflictDoUpdate({
			target: [calendarOccurrenceResponses.eventId, calendarOccurrenceResponses.occurrenceMs, calendarOccurrenceResponses.guest],
			set: { status: response, updatedAt: now },
		});
	};
	const applyLocalCalendarAnswer = async (): Promise<string | null> => {
	let eventId: string | null = null;
	if (plan.action === "delete") {
		// A CalDAV master's override rows hang off dav_object_id, not a foreign key, so remove them with it.
		if (isDavResource) {
			await db.delete(calendarEvents).where(and(eq(calendarEvents.userId, user.id), or(eq(calendarEvents.id, id), eq(calendarEvents.davObjectId, id))));
		} else {
			await db.delete(calendarEvents).where(where);
		}
	} else if (plan.action === "exclude" && existing) {
		const batch: unknown[] = [];
		await updateCalendarEvent(db, { id: existing.id, userId: user.id }, {
			excludedOccurrences: addExcludedOccurrence(existing.excludedOccurrences, plan.occurrence), inviteSender: existing.inviteSender || sender,
			uid: existing.uid ?? invite.uid, organizer, participants: participantsFor(existing), inviteDtstamp: existing.inviteDtstamp ?? invite.dtstamp ?? null,
		}, { schemaReady, existing, rawBody: invite.recurrenceId ? null : rawBody(existing.id), syncLegacy: false, batch });
		// A DAV series keeps its overrides as rows under dav_object_id; native series keep them in calendar_event_overrides.
		if (isDavResource) {
			batch.push(db.delete(calendarEvents).where(and(eq(calendarEvents.userId, user.id), eq(calendarEvents.davObjectId, existing.id), eq(calendarEvents.recurrenceId, plan.occurrence))));
			// Keep the client's body (unmapped lines, alarms) and mark only its rows stale so readers merge from rows.
			batch.push(db.update(davCalendarObjects).set({ rowsHash: null }).where(and(eq(davCalendarObjects.id, existing.id), eq(davCalendarObjects.userId, user.id))));
		}
		await deleteEventOverride(db, existing.id, plan.occurrence.getTime(), { batch, skipParentUpdate: true });
		await db.batch(batch as never);
		eventId = existing.id;
	} else if (plan.action === "none") {
		eventId = existing?.id ?? null;
	} else if (plan.action === "status" && existing) {
		// The calendar already holds a newer revision of this invitation; record the answer without reverting it.
		// One occurrence's answer belongs to that occurrence, never to the whole series.
		await updateCalendarEvent(db, { id: existing.id, userId: user.id }, {
			...(invite.recurrenceId ? {} : { responseStatus: response }),
			inviteSender: existing.inviteSender || sender, timeZone: existing.timeZone ?? userZone,
			uid: existing.uid ?? invite.uid, organizer, participants: participantsFor(existing), inviteDtstamp: existing.inviteDtstamp ?? invite.dtstamp ?? null,
		}, { schemaReady, existing, rawBody: invite.recurrenceId ? null : rawBody(existing.id), syncLegacy: false });
		await recordOccurrenceAnswer(existing.id);
		eventId = existing.id;
	} else if (plan.action === "upsert-override" && existing) {
		// Answering one occurrence of a series edits only that occurrence; the series row keeps its times and
		// revision. Never touches tombstones: those live only in the automatic inbound path.
		await upsertEventOverride(db, existing.id, { occurrenceMs: plan.occurrence.getTime(), startsAt: invite.startsAt, endsAt: invite.endsAt, title: invite.title || null, description: invite.description || null, location: invite.location || null });
		await updateCalendarEvent(db, { id: existing.id, userId: user.id }, {
			inviteSender: existing.inviteSender || sender, timeZone: existing.timeZone ?? userZone,
			uid: existing.uid ?? invite.uid, organizer, participants: participantsFor(existing), inviteDtstamp: existing.inviteDtstamp ?? invite.dtstamp ?? null,
		}, { schemaReady, existing, syncLegacy: false });
		await recordOccurrenceAnswer(existing.id);
		eventId = existing.id;
	} else {
		const values = {
			...inviteEventValues(invite, invite.timeZone ?? userZone, existing?.excludedOccurrences),
			responseStatus: response, inviteMessageId: messageId, inviteSender: existing?.inviteSender || sender,
			uid: existing?.uid ?? invite.uid, organizer, participants: participantsFor(existing), inviteDtstamp: existing?.inviteDtstamp ?? invite.dtstamp ?? null,
		};
		// The colour is chosen only when the row is created, so one the user changed is kept.
		// The reminder is written once on insert, and on update only when the row has none.
		const insertValues = invite.alarmMinutes != null ? { ...values, reminderMinutes: invite.alarmMinutes } : values;
		const updateValues = existing?.reminderMinutes == null ? insertValues : values;
		if (existing) {
			await updateCalendarEvent(db, { id, userId: user.id }, updateValues, { schemaReady, existing, rawBody: rawBody(id) });
		} else {
			// The tentative violet is the event's own colour; an accepted/declined invitation uses the calendar's colour.
			await insertCalendarEvent(db, user.id, { id, userId: user.id, mailboxId: message.mailboxId, color: response === "tentative" ? "#7c3aed" : "#2563eb", useCalendarColor: response !== "tentative", ...insertValues }, { schemaReady, rawBody: rawBody(id) });
		}
		eventId = id;
	}
	return eventId;
	};

	const previousInviteResponse = parseStoredInviteAnswer(message.inviteResponse)?.response ?? null;
	const mailboxAccess = message.mailboxId ? await getMailboxAccessLevel(db, user, message.mailboxId) : null;
	let replySent = false;
	let sentFrom: string | null = null;
	let icloudReply: "confirmed" | "unconfirmed" | "gone" | null = null;
	let appleLink: string | null = null;
	let storedUnconfirmed = false;
	let storedCounter = false;
	let storedGone = false;
	let icloudGone = false;
	// RFC 6047 section 2.3: the reply goes to the ORGANIZER property of the invitation, on any domain
	// (iCloud uses an @imip.me.com relay), never to the message sender or Reply-To as a fallback.
	const replyTo = singleCalendarAddress(invite.organizer);
	const organizerToken = replyTo ? replyTo.slice(0, replyTo.lastIndexOf("@")) : "";
	const iCloudOrganizer = !!replyTo && isICloudOrganizer(replyTo);
	const iCloudInvitation = sendReply && invite.method === "REQUEST" && iCloudOrganizer;
	let icloudLink: ReturnType<typeof extractICloudInvitationLink> = null;
	if (iCloudInvitation && replyTo && organizerToken && !isCounter) {
		icloudLink = extractICloudInvitationLink(await inviteMailBodies(env, message), invite.uid, organizerToken);
	}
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
	const mayReply = !!message.mailboxId && (key ? calendarKeyCanSendInvitations(key, message.mailboxId) : mailboxAccess?.canSendOnBehalf === true);
	const authorizedCandidates: string[] = [];
	if (mayReply && message.mailboxId) {
		for (const candidate of candidates) {
			try {
				await getAuthorizedSenderAddress(env, { userId: user.id, mailboxId: message.mailboxId, from: candidate });
				authorizedCandidates.push(candidate);
			} catch {
				// This invited address cannot be sent from; the reply skips it as well.
			}
		}
	}
	if (iCloudInvitation && (!message.mailboxId || !replyTo || !mayReply)) {
		icloudReply = "unconfirmed";
		storedUnconfirmed = true;
		storedCounter = isCounter;
		appleLink = icloudLink ? icloudReplyLinkFor(icloudLink, response) : null;
	}
	if (sendReply && invite.method === "REQUEST" && message.mailboxId && replyTo && mayReply) {
		if (isCounter && !proposal) return NextResponse.json({ error: "Choose a valid proposed start and end" }, { status: 400 });
		const counterProposal = isCounter ? proposal : null;
		// The iCloud organizer relay address is over 64 characters; Apple's web link answers without mail.
		const mayICloudReply = !counterProposal && iCloudInvitation && appleSender && candidates.length > 0 && !!icloudLink;
		if (mayICloudReply && icloudLink) {
			const host = `${icloudLink.partition}-calendarws.icloud.com`;
			let locale = "en";
			try {
				locale = await getRequestLocale();
			} catch {
				// Outside a Next request (tests and background callers) English is a safe iCloud language.
			}
			let outcome: ICloudReplyOutcome;
			try {
				outcome = await answerICloudInvitation({
					link: icloudLink,
					response,
					timeZone: userZone,
					locale,
					readFirst: previousInviteResponse === response,
				});
			} catch (error) {
				console.error("iCloud invitation reply failed", { messageId, host, error: error instanceof Error ? error.name : "unknown" });
				outcome = { confirmed: false, reason: "network", host, status: null };
			}
			if (outcome.confirmed) {
				icloudReply = "confirmed";
			} else if (outcome.reason === "gone") {
				if (response === "declined") {
					// The event is gone at iCloud, so declining counts as done and leaves no notice.
					icloudReply = "confirmed";
				} else {
					icloudGone = true;
					icloudReply = "gone";
					storedGone = true;
					console.error("iCloud invitation event is gone", { messageId, host, status: outcome.status, reason: outcome.reason });
				}
			} else {
				icloudReply = "unconfirmed";
				appleLink = icloudReplyLinkFor(icloudLink, response);
				console.error("iCloud invitation reply not confirmed", { messageId, host, status: outcome.status, reason: outcome.reason });
			}
		} else {
			let lastError: unknown = null;
			for (const from of candidates) {
				try {
					const mail = counterProposal
						? {
							subject: `New time proposed: ${invite.title}`.replace(/\s+/g, " ").trim(),
							text: `${buildReplyText(from, "proposed a new time for", invite.title, body.note)}\n\nProposed time: ${counterProposal.startsAt.toISOString()} - ${counterProposal.endsAt.toISOString()}`,
							ics: buildCounterIcs(invite, from, counterProposal, typeof body.note === "string" && body.note.trim() ? { message: body.note } : undefined),
							filename: "counter.ics",
							attachmentType: "text/calendar; method=COUNTER; charset=utf-8",
						}
						: buildReplyMail({ invite, attendee: from, response, note: body.note });
					await sendEmail(env, {
						userId: user.id, mailboxId: message.mailboxId, from, to: [replyTo],
						subject: mail.subject, text: mail.text,
						inReplyTo: message.providerMessageId,
						references: message.providerMessageId ? [message.providerMessageId] : undefined,
						threadId: message.threadId,
						attachments: [{ filename: mail.filename, type: mail.attachmentType, content: new TextEncoder().encode(mail.ics).buffer as ArrayBuffer }],
					});
					replySent = true;
					sentFrom = from;
					break;
				} catch (error) {
					// This address may not be one the user can send from; try the next invited address.
					lastError = error;
				}
			}
			if (!replySent && candidates.length) {
				const lastErrorMessage = lastError instanceof Error ? lastError.message : String(lastError ?? "");
				console.error(`Invitation reply for ${messageId} failed from every invited address`, maskICloudSecret(lastErrorMessage, organizerToken));
			}
		}
		// For an iCloud organizer, only Apple's read-back confirms the answer. Any other result is shown honestly.
		if (iCloudInvitation && icloudReply !== "confirmed" && icloudReply !== "gone") {
			icloudReply = "unconfirmed";
			storedUnconfirmed = true;
			storedCounter = !!counterProposal;
			appleLink = !counterProposal && icloudLink ? icloudReplyLinkFor(icloudLink, response) : null;
		}
	}
	// A deleted iCloud event must not appear on our calendar as accepted or tentative; keep an existing pending row for removal.
	const answeredFrom = sentFrom && authorizedCandidates.some((candidate) => normalizeInviteSender(candidate) === normalizeInviteSender(sentFrom)) ? sentFrom : authorizedCandidates[0] ?? null;
	const answerGuest = normalizeInviteSender(answeredFrom ?? "");
	occurrenceAnswerGuest = mayReply && answerGuest && invited.has(answerGuest) ? answerGuest : null;
	const eventId = icloudGone ? existing?.id ?? null : await applyLocalCalendarAnswer();
	// The answer on the message is shared with everyone on the mailbox, so a read-only delegate does not set it.
	if (message.mailboxId && mailboxAccess?.canSendOnBehalf) {
		await db.update(messages).set({ inviteResponse: storedInviteAnswer(response, storedUnconfirmed, storedCounter, storedGone) }).where(eq(messages.id, messageId));
	}
	return NextResponse.json({
		ok: true,
		eventId,
		replySent,
		...(icloudReply ? { icloudReply } : {}),
		...(storedCounter ? { icloudCounter: true } : {}),
		...(appleLink ? { appleLink } : {}),
	});
}

export const GET = appGate("app-email", getHandler);
export const POST = appGate("app-email", postHandler);
