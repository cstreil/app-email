import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { agentDraftMetadata, messageAttachments, messages, messageTracking, outboundJobs } from "@mailflare/plugin-sdk/host/db/schema";
import { sendEmail } from "@mailflare/plugin-sdk/host/lib/email/send";
import { SuppressedRecipientError, suppressedSubmissionError } from "@mailflare/plugin-sdk/host/lib/deliverability/suppression-utils";
import { createOutboundFailure, readOutboundRecipientRefusal, recipientRefusedSubmissionError } from "@mailflare/plugin-sdk/host/lib/email/outbound-failure";
import { loadMessageAttachmentRefs } from "@mailflare/plugin-sdk/host/lib/email/attachments";
import { loadDraftOrigin, type MessageOrigin } from "@mailflare/plugin-sdk/host/lib/email/message-flags";
import { deleteMessageWithObjects } from "@mailflare/plugin-sdk/host/lib/email/message-cleanup";
import { selectInBatches } from "@mailflare/plugin-sdk/host/lib/db-params";
import { newId } from "@mailflare/plugin-sdk/host/lib/ids";
import { deleteUnreferencedObjects } from "@mailflare/plugin-sdk/host/lib/drive/shared-objects";
import { decodeIdentityId, decodeMailboxRef, identityId } from "./ids";
import { listJmapMailboxes, listSendableAddresses } from "./access";
import { getEmailState } from "./state";
import { resolveReplyDraftThread } from "./draft-thread-utils";
import { invalidArguments, JmapError } from "./errors";
import { parseMailboxPatch } from "./mailbox-patch";
import { isArgumentObject, responseMap } from "./request-utils";
import { parseReceivedAt } from "./email-import-utils";
import { invalidEmailUpdateProperties, loadMessages, updateEmailRow } from "./emails";
import type { JmapContext, JmapMethodHandler, JmapSetError } from "./types";

/** One Identity per address the account may send from. */
export async function buildIdentities(ctx: JmapContext) {
	const list: Array<Record<string, unknown>> = [];
	const sendable = (await listJmapMailboxes(ctx)).filter((mailbox) => mailbox.permission !== "read_only");
	const addresses = await Promise.all(sendable.map((mailbox) => listSendableAddresses(ctx, mailbox)));
	for (const [index, mailbox] of sendable.entries()) {
		for (const address of addresses[index]) {
			list.push({
				id: identityId(mailbox.id, address),
				name: mailbox.displayName ?? "",
				email: address,
				replyTo: null,
				bcc: null,
				textSignature: "",
				htmlSignature: "",
				mayDelete: false,
			});
		}
	}
	return list;
}

export const identityGet: JmapMethodHandler = async (ctx, args) => {
	const all = await buildIdentities(ctx);
	const ids = args.ids as string[] | null | undefined;
	const list = ids ? all.filter((item) => ids.includes(item.id as string)) : all;
	const found = new Set(list.map((item) => item.id as string));
	return { accountId: ctx.accountId, state: "identities", list, notFound: ids ? ids.filter((id) => !found.has(id)) : [] };
};

export const identityChanges: JmapMethodHandler = async () => ({ type: "cannotCalculateChanges" });
export const identitySet: JmapMethodHandler = async (ctx, args) => ({
	accountId: ctx.accountId,
	oldState: "identities",
	newState: "identities",
	created: {},
	updated: {},
	destroyed: [],
	notCreated: Object.fromEntries(Object.keys((args.create ?? {}) as object).map((id) => [id, { type: "forbidden" }])),
	notUpdated: Object.fromEntries(Object.keys((args.update ?? {}) as object).map((id) => [id, { type: "forbidden" }])),
	notDestroyed: Object.fromEntries(((args.destroy ?? []) as string[]).map((id) => [id, { type: "forbidden" }])),
});

type SubmissionMeta = { emailId?: unknown; identityId?: unknown; threadId?: unknown };

function submissionMeta(payload: Record<string, unknown>): SubmissionMeta | null {
	return isArgumentObject(payload.jmapSubmission) ? payload.jmapSubmission as SubmissionMeta : null;
}

function envelopeParamsGiven(params: unknown): boolean {
	return params !== undefined && params !== null && (!isArgumentObject(params) || Object.keys(params).length > 0);
}

/** A future `sendAt` or an envelope hold/delivery parameter the server cannot do is refused, never ignored. */
function submissionRefusal(value: Record<string, unknown>): JmapSetError | null {
	if (value.sendAt !== undefined && value.sendAt !== null) {
		const sendAt = parseReceivedAt(value.sendAt);
		if (!sendAt) return { type: "invalidProperties", properties: ["sendAt"], description: "sendAt must be a UTC date" };
		if (sendAt.getTime() > Date.now()) {
			return { type: "invalidProperties", properties: ["sendAt"], description: "Delayed sending is not supported (maxDelayedSend is 0)" };
		}
	}
	if (value.hold !== undefined && value.hold !== null && value.hold !== false) {
		return { type: "invalidProperties", properties: ["hold"], description: "Holding a submission is not supported" };
	}
	if (value.envelope !== undefined && value.envelope !== null) {
		if (!isArgumentObject(value.envelope)) return { type: "invalidProperties", properties: ["envelope"] };
		const envelope = value.envelope;
		const mailFrom = envelope.mailFrom;
		const rcptTo = envelope.rcptTo;
		const hasHold = (isArgumentObject(mailFrom) && envelopeParamsGiven(mailFrom.parameters))
			|| (Array.isArray(rcptTo) && rcptTo.some((entry) => isArgumentObject(entry) && envelopeParamsGiven(entry.parameters)));
		if (hasHold) {
			return { type: "invalidProperties", properties: ["envelope"], description: "Envelope parameters (hold or delivery options) are not supported" };
		}
	}
	return null;
}

type SuccessfulSubmission = {
	creationId: string;
	submissionId: string;
	draftId: string;
	sentId: string;
	threadId: string;
	jobExists: boolean;
};

/**
 * EmailSubmission/set sends a draft. RFC 8621 §7.5: the draft is not destroyed by
 * default; onSuccessUpdateEmail and onSuccessDestroyEmail request the Email
 * changes and are answered in one implicit Email/set response. In the common
 * case of moving the draft to Sent and removing $draft, the submitted draft id
 * survives as the single sent message instead of leaving two sent copies.
 */
export const emailSubmissionSet: JmapMethodHandler = async (ctx, args) => {
	const oldState = await getEmailState(ctx);
	const created = responseMap<unknown>();
	const notCreated = responseMap<unknown>();
	const successful: SuccessfulSubmission[] = [];

	const onSuccessUpdate = args.onSuccessUpdateEmail ?? null;
	if (onSuccessUpdate !== null && !isArgumentObject(onSuccessUpdate)) throw invalidArguments("onSuccessUpdateEmail must be an object or null");
	const onSuccessDestroy = args.onSuccessDestroyEmail ?? null;
	if (onSuccessDestroy !== null && (!Array.isArray(onSuccessDestroy) || onSuccessDestroy.some((id) => typeof id !== "string"))) {
		throw invalidArguments("onSuccessDestroyEmail must be an array of submission ids or null");
	}
	const destroyRefs = (onSuccessDestroy ?? []) as string[];

	for (const [creationId, value] of Object.entries((args.create ?? {}) as Record<string, Record<string, unknown>>)) {
		if (!isArgumentObject(value)) {
			notCreated[creationId] = { type: "invalidProperties" };
			continue;
		}
		if (typeof value.emailId !== "string") {
			notCreated[creationId] = { type: "invalidProperties", properties: ["emailId"] };
			continue;
		}
		const creationRef = value.emailId.replace(/^#/, "");
		const emailId = Object.hasOwn(ctx.createdIds, creationRef) ? ctx.createdIds[creationRef] : value.emailId;
		const identity = typeof value.identityId === "string" ? decodeIdentityId(value.identityId) : null;
		const accessible = await listJmapMailboxes(ctx);
		if (!identity || !accessible.some((mailbox) => mailbox.id === identity.mailboxId && mailbox.permission !== "read_only")) {
			notCreated[creationId] = { type: "invalidProperties", properties: ["identityId"] };
			continue;
		}
		const [draft] = await ctx.db.select().from(messages).where(and(eq(messages.id, emailId), eq(messages.status, "draft"))).limit(1);
		if (!draft || draft.userId !== ctx.auth.userId || draft.mailboxId !== identity.mailboxId) {
			notCreated[creationId] = { type: "invalidProperties", properties: ["emailId"], description: "Not a draft of this account" };
			continue;
		}
		const refusal = submissionRefusal(value);
		if (refusal) {
			notCreated[creationId] = refusal;
			continue;
		}
		// AI drafts must pass the human review step that /api/send enforces.
		const [agentDraft] = await ctx.db.select({ draftId: agentDraftMetadata.draftId }).from(agentDraftMetadata).where(eq(agentDraftMetadata.draftId, draft.id)).limit(1);
		if (agentDraft) {
			notCreated[creationId] = { type: "forbidden", description: "Review and confirm this AI draft in Mailflare before sending" };
			continue;
		}
		const failedJobsBefore = new Set((await ctx.db.select({ id: outboundJobs.id }).from(outboundJobs).where(and(eq(outboundJobs.userId, ctx.auth.userId), eq(outboundJobs.status, "failed")))).map((job) => job.id));
		try {
			const attachments = await loadMessageAttachmentRefs(ctx.env, draft.id);
			const resolvedThreadId = draft.threadId ?? await resolveReplyDraftThread(ctx, identity.mailboxId, draft.inReplyTo, draft.references);
			const threadId = resolvedThreadId ?? draft.id;
			const sendAt = new Date().toISOString();
			let origin: MessageOrigin | null = null;
			try {
				origin = await loadDraftOrigin(ctx.db, draft.id);
			} catch (error) {
				console.error("Draft origin lookup failed", error);
			}
			const sendInput = {
				userId: ctx.auth.userId,
				from: identity.address,
				to: draft.toAddr,
				cc: draft.ccAddr ?? undefined,
				bcc: draft.bccAddr ?? undefined,
				subject: draft.subject ?? "(no subject)",
				text: draft.textBody ?? undefined,
				html: draft.htmlBody ?? undefined,
				inReplyTo: draft.inReplyTo,
				references: draft.references,
				threadId: resolvedThreadId,
				mailboxId: identity.mailboxId,
				attachments,
				origin,
				allowedMailboxIds: ctx.auth.mailboxIds ?? undefined,
				publicOrigin: ctx.origin,
				jmapSubmission: { emailId: draft.id, identityId: value.identityId, threadId },
				discardFailedCopy: true,
			};
			const result = await sendEmail(ctx.env, sendInput as unknown as Parameters<typeof sendEmail>[1]);
			// From here on the provider has the mail. Bookkeeping failures are logged, never turned into
			// notCreated, because a client retry would send the message a second time.
			let job: { id: string } | undefined;
			try {
				// The outbound job is what EmailSubmission/get and /query can answer from.
				const jobs = await ctx.db
					.select({ id: outboundJobs.id })
					.from(outboundJobs)
					.where(and(eq(outboundJobs.userId, ctx.auth.userId), eq(outboundJobs.messageId, result.messageId)))
					.orderBy(desc(outboundJobs.createdAt))
					.limit(1);
				job = jobs[0];
			} catch (error) {
				console.error(`Submission job lookup failed after sending ${draft.id}`, error);
			}
			const submissionId = job?.id ?? result.messageId;
			if (resolvedThreadId && !draft.threadId) {
				try {
					await ctx.db.update(messages).set({ threadId: resolvedThreadId }).where(eq(messages.id, draft.id));
				} catch (error) {
					console.error(`Submission thread update failed after sending ${draft.id}`, error);
				}
			}
			ctx.createdIds[creationId] = submissionId;
			created[creationId] = {
				id: submissionId,
				identityId: value.identityId,
				emailId: draft.id,
				threadId,
				envelope: null,
				sendAt,
				undoStatus: "final",
				deliveryStatus: null,
				dsnBlobIds: [],
				mdnBlobIds: [],
			};
			successful.push({ creationId, submissionId, draftId: draft.id, sentId: result.messageId, threadId, jobExists: !!job });
		} catch (error) {
			// A refused submission must stay findable for support even when sendEmail failed before storing a job.
			try {
				const failedJobs = await ctx.db.select({ id: outboundJobs.id }).from(outboundJobs).where(and(eq(outboundJobs.userId, ctx.auth.userId), eq(outboundJobs.status, "failed")));
				if (!failedJobs.some((job) => !failedJobsBefore.has(job.id))) {
					await ctx.db.insert(outboundJobs).values({
						id: newId("job"),
						userId: ctx.auth.userId,
						messageId: null,
						status: "failed",
						payload: JSON.stringify({
							userId: ctx.auth.userId,
							mailboxId: identity.mailboxId,
							from: identity.address,
							to: draft.toAddr,
							cc: draft.ccAddr ?? undefined,
							bcc: draft.bccAddr ?? undefined,
							subject: draft.subject ?? "(no subject)",
							jmapSubmission: { emailId: draft.id, identityId: value.identityId, threadId: draft.threadId ?? draft.id },
						}),
						error: JSON.stringify(createOutboundFailure(error, false)),
					});
				}
			} catch (jobError) {
				console.error(`Could not record refused JMAP submission for ${draft.id}`, jobError);
			}
			if (error instanceof SuppressedRecipientError) {
				notCreated[creationId] = suppressedSubmissionError(error, [draft.toAddr, draft.ccAddr, draft.bccAddr]);
				continue;
			}
			const refusal = readOutboundRecipientRefusal(error);
			if (refusal) {
				notCreated[creationId] = recipientRefusedSubmissionError(refusal, [draft.toAddr, draft.ccAddr, draft.bccAddr]);
				continue;
			}
			notCreated[creationId] = { type: "forbidden", description: error instanceof Error ? error.message : "Send failed" };
		}
	}

	let afterSubmitState = oldState;
	try {
		afterSubmitState = await getEmailState(ctx);
	} catch (error) {
		console.error("Submission state lookup failed after sending", error);
	}
	const updated = responseMap<{ mailboxIds: Record<string, boolean> } | null>();
	const notUpdated = responseMap<unknown>();
	const destroyed: string[] = [];
	const notDestroyed = responseMap<unknown>();

	const resolveSubmission = (key: string): SuccessfulSubmission | undefined => {
		if (key.startsWith("#")) return successful.find((item) => item.creationId === key.slice(1));
		return successful.find((item) => item.submissionId === key || item.draftId === key);
	};
	const destroyTargets = new Set<string>();
	for (const key of destroyRefs) {
		const found = resolveSubmission(key);
		if (found) destroyTargets.add(found.draftId);
	}
	const patches = new Map<string, unknown>();
	if (isArgumentObject(onSuccessUpdate)) {
		for (const [key, patch] of Object.entries(onSuccessUpdate)) {
			const found = resolveSubmission(key);
			if (found) patches.set(found.draftId, patch);
		}
	}
	const implicitRequested = successful.length > 0 && ((isArgumentObject(onSuccessUpdate) && Object.keys(onSuccessUpdate).length > 0) || destroyRefs.length > 0);

	if (implicitRequested) {
		for (const item of successful) {
			if (destroyTargets.has(item.draftId)) {
				try {
					const [draftRow] = await loadMessages(ctx, [item.draftId]);
					if (!draftRow) {
						notDestroyed[item.draftId] = { type: "notFound" };
						continue;
					}
					await deleteMessageWithObjects(ctx.env, ctx.db, draftRow.id, draftRow.rawR2Key);
					destroyed.push(item.draftId);
				} catch (error) {
					console.error(`Submission destroy follow-up failed after sending ${item.draftId}`, error);
					notDestroyed[item.draftId] = { type: "serverFail", description: error instanceof Error ? error.message : "Could not destroy the Email" };
				}
				continue;
			}
			if (!patches.has(item.draftId)) continue;
			const patchValue = patches.get(item.draftId);
			if (!isArgumentObject(patchValue)) {
				notUpdated[item.draftId] = { type: "invalidProperties" };
				continue;
			}
			const patch = patchValue;
			try {
				const [draftRow] = await loadMessages(ctx, [item.draftId]);
				if (!draftRow || !draftRow.mailboxId) {
					notUpdated[item.draftId] = { type: "notFound" };
					continue;
				}
				let adoptSent = false;
				if (invalidEmailUpdateProperties(patch, item.draftId).length === 0) {
					const requested = parseMailboxPatch(draftRow, patch);
					if (requested && !("error" in requested)) {
						const target = decodeMailboxRef(requested.targetId);
						adoptSent = target?.kind === "role" && target.role === "sent";
					}
				}
				if (adoptSent) {
					if (item.jobExists) {
						await ctx.db.update(outboundJobs).set({ messageId: item.draftId }).where(eq(outboundJobs.id, item.submissionId));
					}
					const [sentRow] = await ctx.db.select().from(messages).where(eq(messages.id, item.sentId)).limit(1);
					if (sentRow) {
						// The draft's files are copies of what the send put on the sent row. Replace the draft's
						// copies with the sent row's attachment rows instead of deleting them: shared download
						// links, inline cid parts and read-receipt tracking rows point at those rows and keep
						// working after the sent copy is folded away.
						const draftFiles = await ctx.db
							.select({ id: messageAttachments.id, r2Key: messageAttachments.r2Key })
							.from(messageAttachments)
							.where(eq(messageAttachments.messageId, item.draftId));
						await ctx.db.batch([
							ctx.db.update(messages).set({
								status: "sent",
								direction: "outbound",
								privateDraft: false,
								read: true,
								providerMessageId: sentRow.providerMessageId,
								threadId: sentRow.threadId,
								textBody: sentRow.textBody,
								htmlBody: sentRow.htmlBody,
								snippet: sentRow.snippet,
								createdAt: sentRow.createdAt,
							}).where(eq(messages.id, item.draftId)),
							ctx.db.delete(messageAttachments).where(eq(messageAttachments.messageId, item.draftId)),
							ctx.db.update(messageAttachments).set({ messageId: item.draftId }).where(eq(messageAttachments.messageId, sentRow.id)),
							ctx.db.delete(messageTracking).where(eq(messageTracking.messageId, item.draftId)),
							ctx.db.update(messageTracking).set({ messageId: item.draftId }).where(eq(messageTracking.messageId, sentRow.id)),
						]);
						await deleteUnreferencedObjects(ctx.env, ctx.db, draftFiles.map((file) => file.r2Key), {
							attachmentIds: draftFiles.map((file) => file.id),
						});
						// The sent row itself is folded into the submitted draft; its files now belong to the draft.
						await deleteMessageWithObjects(ctx.env, ctx.db, sentRow.id, sentRow.rawR2Key);
					} else {
						await ctx.db.update(messages).set({ status: "sent", direction: "outbound", privateDraft: false, read: true }).where(eq(messages.id, item.draftId));
					}
				}
				const [rowAfter] = await loadMessages(ctx, [item.draftId]);
				if (!rowAfter || !rowAfter.mailboxId) {
					notUpdated[item.draftId] = { type: "notFound" };
					continue;
				}
				const mailboxRows = await listJmapMailboxes(ctx);
				const mailboxById = new Map(mailboxRows.map((mailbox) => [mailbox.id, mailbox]));
				const result = await updateEmailRow(ctx, rowAfter, patch, {
					accessible: new Set(mailboxRows.map((mailbox) => mailbox.id)),
					writable: new Set(mailboxRows.filter((mailbox) => mailbox.permission !== "read_only").map((mailbox) => mailbox.id)),
					manageable: new Set(mailboxRows.filter((mailbox) => mailbox.permission === "full_access").map((mailbox) => mailbox.id)),
					mailboxById,
					allowDraftSend: true,
				});
				if ("error" in result) notUpdated[item.draftId] = result.error;
				else updated[item.draftId] = result.mailboxIds ? { mailboxIds: result.mailboxIds } : null;
			} catch (error) {
				console.error(`Submission Email update failed after sending ${item.draftId}`, error);
				notUpdated[item.draftId] = { type: "serverFail", description: error instanceof Error ? error.message : "Could not update the Email" };
			}
		}
	}

	let newState = afterSubmitState;
	try {
		newState = await getEmailState(ctx);
	} catch (error) {
		console.error("Submission final state lookup failed after sending", error);
	}
	const implicitEmailSet = implicitRequested
		? {
			accountId: ctx.accountId,
			oldState: afterSubmitState,
			newState,
			created: {},
			updated: { ...updated },
			destroyed,
			notCreated: {},
			notUpdated: { ...notUpdated },
			notDestroyed: { ...notDestroyed },
		}
		: undefined;

	return {
		accountId: ctx.accountId,
		oldState,
		newState,
		created: { ...created },
		updated: {},
		destroyed: [],
		notCreated: { ...notCreated },
		notUpdated: Object.fromEntries(Object.entries((args.update ?? {}) as Record<string, unknown>).map(([id, patch]) => [
			id,
			isArgumentObject(patch) && patch.undoStatus === "canceled"
				? { type: "cannotUnsend", description: "Submissions cannot be unsent" }
				: { type: "forbidden" },
		])),
		notDestroyed: Object.fromEntries(((args.destroy ?? []) as string[]).map((id) => [id, { type: "forbidden" }])),
		...(implicitEmailSet ? { __implicitEmailSet: implicitEmailSet } : {}),
	};
};

type SubmissionObject = {
	id: string;
	identityId: string;
	emailId: string;
	threadId: string;
	envelope: null;
	sendAt: string;
	undoStatus: "final";
	deliveryStatus: null;
	dsnBlobIds: string[];
	mdnBlobIds: string[];
};

function addressOf(value: string): string {
	return (value.match(/<([^>]+)>/)?.[1] ?? value).trim().toLowerCase();
}

/** EmailSubmission objects from the outbound jobs the account still knows (failed attempts are not submissions). */
async function listSubmissions(ctx: JmapContext): Promise<Array<{ object: SubmissionObject; sendAtMs: number }>> {
	const accessible = new Set((await listJmapMailboxes(ctx)).map((mailbox) => mailbox.id));
	const jobs = await ctx.db
		.select()
		.from(outboundJobs)
		.where(and(eq(outboundJobs.userId, ctx.auth.userId), ne(outboundJobs.status, "failed")))
		.orderBy(desc(outboundJobs.createdAt));
	const parsed: Array<{ job: typeof jobs[number]; payload: Record<string, unknown> | null; meta: SubmissionMeta | null }> = [];
	const emailIds = new Set<string>();
	for (const job of jobs) {
		let payload: Record<string, unknown> | null = null;
		try {
			const value = JSON.parse(job.payload) as unknown;
			if (isArgumentObject(value)) payload = value;
		} catch {
			payload = null;
		}
		const meta = payload ? submissionMeta(payload) : null;
		const mailboxId = payload && typeof payload.mailboxId === "string" ? payload.mailboxId : null;
		const identityMailboxId = typeof meta?.identityId === "string" ? decodeIdentityId(meta.identityId)?.mailboxId : undefined;
		// A key scoped to some mailboxes must not see submissions of the account's other mailboxes.
		if ((mailboxId && !accessible.has(mailboxId)) || (identityMailboxId && !accessible.has(identityMailboxId))) continue;
		const emailId = typeof meta?.emailId === "string" ? meta.emailId : job.messageId;
		if (emailId) emailIds.add(emailId);
		if (job.messageId) emailIds.add(job.messageId);
		parsed.push({ job, payload, meta });
	}
	// D1 rejects statements with more than 100 bound parameters; a busy account has more sends than that.
	const rows = emailIds.size
		? await selectInBatches([...emailIds], (batch) => ctx.db.select({ id: messages.id, threadId: messages.threadId }).from(messages).where(inArray(messages.id, batch)))
		: [];
	const threadById = new Map(rows.map((row) => [row.id, row.threadId ?? row.id]));
	const list: Array<{ object: SubmissionObject; sendAtMs: number }> = [];
	for (const { job, payload, meta } of parsed) {
		const emailId = typeof meta?.emailId === "string" ? meta.emailId : job.messageId;
		if (!emailId) continue;
		const mailboxId = payload && typeof payload.mailboxId === "string" ? payload.mailboxId : null;
		const from = payload && typeof payload.from === "string" ? payload.from : null;
		const identity = typeof meta?.identityId === "string"
			? meta.identityId
			: mailboxId && from ? identityId(mailboxId, addressOf(from)) : null;
		if (!identity) continue;
		const threadId = typeof meta?.threadId === "string" ? meta.threadId : threadById.get(emailId) ?? job.messageId ?? emailId;
		const sendAt = job.scheduledAt ?? job.createdAt;
		list.push({
			object: {
				id: job.id,
				identityId: identity,
				emailId,
				threadId,
				envelope: null,
				sendAt: sendAt.toISOString(),
				undoStatus: "final",
				deliveryStatus: null,
				dsnBlobIds: [],
				mdnBlobIds: [],
			},
			sendAtMs: sendAt.getTime(),
		});
	}
	return list;
}

const SUBMISSION_PROPERTIES = new Set(["id", "identityId", "emailId", "threadId", "envelope", "sendAt", "undoStatus", "deliveryStatus", "dsnBlobIds", "mdnBlobIds"]);

function pickSubmission(object: SubmissionObject, properties: unknown): Record<string, unknown> {
	if (properties === undefined || properties === null) return object;
	if (!Array.isArray(properties) || properties.some((property) => typeof property !== "string")) throw invalidArguments("properties must be an array of property names or null");
	const unknown = properties.filter((property) => !SUBMISSION_PROPERTIES.has(property));
	if (unknown.length) throw invalidArguments(`Unknown EmailSubmission properties: ${unknown.join(", ")}`);
	const picked: Record<string, unknown> = { id: object.id };
	for (const property of properties as string[]) picked[property] = object[property as keyof SubmissionObject];
	return picked;
}

export const emailSubmissionGet: JmapMethodHandler = async (ctx, args) => {
	const ids = args.ids as string[] | null | undefined;
	if (ids !== undefined && ids !== null && (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))) throw invalidArguments("ids must be an array of ids or null");
	const all = (await listSubmissions(ctx)).map((item) => item.object);
	const wanted = ids ? all.filter((item) => ids.includes(item.id)) : all;
	const found = new Set(wanted.map((item) => item.id));
	return {
		accountId: ctx.accountId,
		state: await getEmailState(ctx),
		list: wanted.map((item) => pickSubmission(item, args.properties)),
		notFound: ids ? ids.filter((id) => !found.has(id)) : [],
	};
};

function dateFilter(value: unknown, field: string): Date {
	if (typeof value !== "string" || !value.trim()) throw invalidArguments(`${field} must be a UTC date`);
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) throw invalidArguments(`${field} must be a UTC date`);
	return date;
}

function idListFilter(value: unknown, field: string): string[] {
	if (!Array.isArray(value) || value.some((id) => typeof id !== "string")) throw invalidArguments(`${field} must be an array of ids`);
	return value as string[];
}

export const emailSubmissionQuery: JmapMethodHandler = async (ctx, args) => {
	const all = await listSubmissions(ctx);
	const filter = args.filter;
	if (filter !== undefined && filter !== null && !isArgumentObject(filter)) throw invalidArguments("filter must be an object or null");
	const conditions = (filter ?? {}) as Record<string, unknown>;
	const supported = new Set(["identityIds", "emailIds", "threadIds", "undoStatus", "before", "after"]);
	for (const key of Object.keys(conditions)) if (!supported.has(key)) throw new JmapError("unsupportedFilter", `Unsupported EmailSubmission filter condition: ${key}`);
	const identityIds = conditions.identityIds !== undefined ? idListFilter(conditions.identityIds, "identityIds") : null;
	const emailIds = conditions.emailIds !== undefined ? idListFilter(conditions.emailIds, "emailIds") : null;
	const threadIds = conditions.threadIds !== undefined ? idListFilter(conditions.threadIds, "threadIds") : null;
	if (conditions.undoStatus !== undefined && typeof conditions.undoStatus !== "string") throw invalidArguments("undoStatus must be a string");
	const before = conditions.before !== undefined ? dateFilter(conditions.before, "before") : null;
	const after = conditions.after !== undefined ? dateFilter(conditions.after, "after") : null;
	let rows = all.filter(({ object, sendAtMs }) => {
		if (identityIds && !identityIds.includes(object.identityId)) return false;
		if (emailIds && !emailIds.includes(object.emailId)) return false;
		if (threadIds && !threadIds.includes(object.threadId)) return false;
		if (typeof conditions.undoStatus === "string" && object.undoStatus !== conditions.undoStatus) return false;
		if (before && sendAtMs >= before.getTime()) return false;
		if (after && sendAtMs < after.getTime()) return false;
		return true;
	});
	const sortArg = args.sort;
	if (sortArg !== undefined && sortArg !== null && !Array.isArray(sortArg)) throw invalidArguments("sort must be an array of comparators");
	const comparators = (Array.isArray(sortArg) && sortArg.length ? sortArg : [{ property: "sentAt", isAscending: false }]) as Array<Record<string, unknown>>;
	for (const comparator of comparators) {
		if (!isArgumentObject(comparator) || typeof comparator.property !== "string") throw invalidArguments("sort must be an array of comparators");
		if (!["emailId", "threadId", "sentAt", "sendAt"].includes(comparator.property)) throw invalidArguments(`Cannot sort EmailSubmissions by ${comparator.property}`);
	}
	rows = [...rows].sort((left, right) => {
		for (const comparator of comparators) {
			const property = comparator.property as string;
			let comparison = 0;
			if (property === "emailId") comparison = left.object.emailId.localeCompare(right.object.emailId);
			else if (property === "threadId") comparison = left.object.threadId.localeCompare(right.object.threadId);
			else comparison = left.sendAtMs - right.sendAtMs;
			if (comparison !== 0) return comparator.isAscending === false ? -comparison : comparison;
		}
		return left.object.id.localeCompare(right.object.id);
	});
	const total = rows.length;
	let position = Number(args.position ?? 0);
	if (!Number.isInteger(position)) throw invalidArguments("position must be an integer");
	let limit = args.limit == null ? total : Number(args.limit);
	if (!Number.isInteger(limit) || limit < 0) throw invalidArguments("limit must be a non-negative integer");
	if (position < 0) position = Math.max(total + position, 0);
	if (args.anchor !== undefined && args.anchor !== null) {
		const index = rows.findIndex((item) => item.object.id === args.anchor);
		if (index < 0) return { type: "anchorNotFound" };
		const anchorOffset = Number(args.anchorOffset ?? 0);
		if (!Number.isInteger(anchorOffset)) throw invalidArguments("anchorOffset must be an integer");
		position = Math.max(index + anchorOffset, 0);
	}
	const page = rows.slice(position, position + limit).map((item) => item.object.id);
	return {
		accountId: ctx.accountId,
		queryState: await getEmailState(ctx),
		canCalculateChanges: false,
		position,
		ids: page,
		total,
	};
};
export const emailSubmissionChanges: JmapMethodHandler = async () => ({ type: "cannotCalculateChanges" });
