import { isArgumentObject, responseMap, validateEmailQueryArguments } from "./request-utils";
import { and, asc, count, countDistinct, desc, eq, inArray, sql } from "drizzle-orm";
import { emailChangesSince, threadChangesSince } from "./changes";
import { messages } from "@mailflare/plugin-sdk/host/db/schema";
import { DRAFT_FILTER_PARAMS, draftsVisibleTo, isOthersDraft, logMessageHidden } from "@mailflare/plugin-sdk/host/lib/email/draft-access";
import { newId } from "@mailflare/plugin-sdk/host/lib/ids";
import { buildSnippet, parseRawMime } from "@mailflare/plugin-sdk/host/lib/email/parse";
import { getAuthorizedSenderAddress } from "@mailflare/plugin-sdk/host/lib/email/sender";
import { formatEmailAddress, joinEmailAddressList } from "@mailflare/plugin-sdk/host/lib/email/address";
import { resolveThreadId } from "@mailflare/plugin-sdk/host/lib/email/threading";
import { MAX_ATTACHMENT_COUNT, storeMessageAttachments } from "@mailflare/plugin-sdk/host/lib/email/attachments";
import { getOutboundAttachmentMaxMb } from "@mailflare/plugin-sdk/host/lib/email/attachment-policy";
import { deleteMessageWithObjects } from "@mailflare/plugin-sdk/host/lib/email/message-cleanup";
import { applySpamFeedback } from "@mailflare/plugin-sdk/host/lib/spam/service";
import type { SessionUser } from "@mailflare/plugin-sdk/host/lib/auth/types";
import type { MailboxAccessLevel } from "@mailflare/plugin-sdk/host/lib/mailboxes/types";
import { setMessageLabels } from "@mailflare/plugin-sdk/host/lib/labels/service";
import { KEYWORD_ANSWERED, KEYWORD_FLAGGED, KEYWORD_FORWARDED, KEYWORD_SEEN, LIMITS } from "./constants";
import { loadMessageFlags, loadMessageFlagsFor, messageFlagsAvailable, setMessageFlags, type MessageFlags } from "@mailflare/plugin-sdk/host/lib/email/message-flags";
import { JmapError, invalidArguments } from "./errors";
import { decodeBlobId, decodeMailboxRef } from "./ids";
import { parseMailboxPatch, planMailboxMove } from "./mailbox-patch";
import { resolveReplyDraftThread } from "./draft-thread-utils";
import { buildEmailObject, loadAttachmentsByMessage, resolveHeaderProperty } from "./email-objects";
import { parseReceivedAt, resolveDraftsMailbox, resolveImportMailbox } from "./email-import-utils";
import { filterToSql, mailboxRefCondition, sortToSql, tieBreakToSql } from "./email-query";
import { dialectOf } from "@mailflare/plugin-sdk/host/db/introspect";
import { getEmailState } from "./state";
import { cachedForState } from "./state-cache";
import { loadPromotionModes, type PromotionMode } from "@mailflare/plugin-sdk/host/lib/promotions/settings";
import { findFolder, listAccessibleMailboxIdSet, listJmapMailboxes } from "./access";
import { deleteUpload, openUpload, readUpload, storeRawDraftMime, storeRawImportMime } from "./blobs";
import { labelKeywordsForMessages, labelsOfMessage } from "./labels";
import { parseKeywordInput, parseKeywordUpdate, splitKeywords, type KeywordUpdate } from "./keywords";
import { ensureLabelsForKeywords, keywordLimitError, planKeywordUpdate, type LabelKeywordPlan } from "./email-keywords";
import type { AccessibleMailbox, Comparator, EmailAddressObject, Filter, JmapContext, JmapMethodHandler, JmapSetError } from "./types";
import type { AttachmentContent } from "@mailflare/plugin-sdk/host/lib/email/attachment-types";

type MessageRow = typeof messages.$inferSelect;

type InsertMessageRow = {
	userId?: string;
	mailboxId: string;
	direction: "inbound" | "outbound";
	folderId?: string | null;
	status: string;
	privateDraft?: boolean;
	fromAddr: string;
	toAddr: string;
	ccAddr: string | null;
	bccAddr: string | null;
	subject: string | null;
	textBody: string | null;
	htmlBody: string | null;
	inReplyTo: string | null;
	references: string | null;
	read: boolean;
	starred: boolean;
	threadId: string | null;
	providerMessageId: string | null;
	rawR2Key: string | null;
	createdAt?: Date;
};

async function insertMessage(ctx: JmapContext, row: InsertMessageRow): Promise<string> {
	const id = newId("msg");
	await ctx.db.insert(messages).values({
		id,
		userId: row.userId ?? ctx.auth.userId,
		mailboxId: row.mailboxId,
		direction: row.direction,
		folderId: row.folderId ?? null,
		status: row.status,
		privateDraft: row.privateDraft ?? false,
		fromAddr: row.fromAddr,
		toAddr: row.toAddr,
		ccAddr: row.ccAddr,
		bccAddr: row.bccAddr,
		subject: row.subject,
		snippet: buildSnippet(row.textBody, row.htmlBody),
		textBody: row.textBody,
		htmlBody: row.htmlBody,
		read: row.read,
		starred: row.starred,
		inReplyTo: row.inReplyTo,
		references: row.references,
		threadId: row.threadId,
		providerMessageId: row.providerMessageId,
		rawR2Key: row.rawR2Key,
		...(row.createdAt ? { createdAt: row.createdAt } : {}),
	});
	return id;
}

async function scope(ctx: JmapContext) {
	const ids = Array.from(await listAccessibleMailboxIdSet(ctx));
	const mailboxScope = ids.length ? inArray(messages.mailboxId, ids) : ctx.auth.mailboxIds ? sql`1 = 0` : eq(messages.userId, ctx.auth.userId);
	// Other users' drafts in a shared mailbox are private, as over REST.
	return { ids, condition: and(mailboxScope, draftsVisibleTo(ctx.auth.userId))! };
}

/** D1 caps bound parameters per query at 100, and the id list is all `loadMessages` binds. */
const LOAD_MESSAGES_BATCH = 100;

/**
 * The rows for `ids` that the account may read.
 *
 * Rows are fetched by primary key alone and the scope (accessible mailbox, drafts private to their
 * author) is applied to what comes back. With the scope in the WHERE clause, SQLite without statistics
 * prefers the `mailbox_id` index and walks the whole mailbox to return a handful of rows, which on D1
 * is billed per row read.
 */
export async function loadMessages(ctx: JmapContext, ids: string[]): Promise<MessageRow[]> {
	if (ids.length === 0) return [];
	const accessible = await listAccessibleMailboxIdSet(ctx);
	// The same rule as `scope()`: a key limited to mailboxes it no longer reaches sees nothing.
	const inScope = (row: MessageRow) => (accessible.size ? !!row.mailboxId && accessible.has(row.mailboxId) : !ctx.auth.mailboxIds && row.userId === ctx.auth.userId);
	// Callers key rows by id, so dedupe first: an id split over two batches would otherwise return its row twice.
	const unique = [...new Set(ids)];
	const rows: MessageRow[] = [];
	for (let offset = 0; offset < unique.length; offset += LOAD_MESSAGES_BATCH) {
		const found = await ctx.db.select().from(messages).where(inArray(messages.id, unique.slice(offset, offset + LOAD_MESSAGES_BATCH)));
		// Other users' drafts in a shared mailbox are private, as over REST.
		for (const row of found) if (inScope(row) && !isOthersDraft(row, ctx.auth.userId)) rows.push(row);
	}
	return rows;
}

type Row = typeof messages.$inferSelect;

/** Modes of the mailboxes that hold a promotion among `rows`, for the `$promotion` keyword; no query when there is none. */
async function promotionModesOf(ctx: JmapContext, rows: Row[]): Promise<ReadonlyMap<string, PromotionMode> | undefined> {
	const ids = [...new Set(rows.filter((row) => row.category === "promotions" && row.mailboxId).map((row) => row.mailboxId!))];
	return ids.length ? loadPromotionModes(ctx.db, ids) : undefined;
}

export const emailGet: JmapMethodHandler = async (ctx, args) => {
	const ids = args.ids as string[] | null | undefined;
	if (!ids) throw new JmapError("requestTooLarge", "Email/get needs an explicit list of ids");
	if (ids.length > LIMITS.maxObjectsInGet) throw new JmapError("requestTooLarge");
	const properties = args.properties as string[] | null | undefined;
	const fetchBodies = !!(args.fetchTextBodyValues || args.fetchHTMLBodyValues || args.fetchAllBodyValues);
	const maxBodyValueBytes = Number(args.maxBodyValueBytes ?? 0);

	const rows = await loadMessages(ctx, ids);
	const attachments = await loadAttachmentsByMessage(ctx, rows.map((row) => row.id));
	const promotionModes = await promotionModesOf(ctx, rows);
	const labelKeywords = !properties || properties.includes("keywords") ? await labelKeywordsForMessages(ctx, rows.map((row) => row.id)) : undefined;
	const flags = !properties || properties.includes("keywords") ? await loadMessageFlags(ctx.db, rows.map((row) => row.id)) : undefined;
	const found = new Set<string>();
	const list = rows.map((row) => {
		found.add(row.id);
		const full = buildEmailObject(row, attachments.get(row.id) ?? [], { fetchBodies, maxBodyValueBytes, promotionModes, labelKeywords: labelKeywords?.get(row.id), flags: flags?.get(row.id) });
		if (!properties) return full;
		const picked: Record<string, unknown> = { id: row.id };
		for (const key of properties) {
			if (key.startsWith("header:")) picked[key] = resolveHeaderProperty(row, key);
			else if (Object.hasOwn(full, key)) picked[key] = (full as Record<string, unknown>)[key];
		}
		return picked;
	});
	return { accountId: ctx.accountId, state: await getEmailState(ctx), list, notFound: ids.filter((id) => !found.has(id)) };
};

/** Whether an Email/query answer depends on messages and labels alone, and so only changes when the state does. */
function cacheableQuery(args: Record<string, unknown>): boolean {
	const serialized = JSON.stringify([args.filter ?? null, args.sort ?? null]);
	// Attachments and the computed size read another table (or rows that its change log may lag), so these queries run fresh.
	return !serialized.includes('"hasAttachment"')
		&& !serialized.includes('"minSize"')
		&& !serialized.includes('"maxSize"')
		&& !serialized.includes('"size"');
}

/** How many ordered ids Email/query loads when it has to resolve an anchor or collapse threads. */
const MATERIALISED_QUERY_LIMIT = 10_000;

export const emailQuery: JmapMethodHandler = async (ctx, args) => {
	validateEmailQueryArguments(args);
	const { ids: accessibleIds, condition } = await scope(ctx);
	const dialect = dialectOf(ctx.env.DB);
	const usesFlags = /\$(?:answered|forwarded)\b/i.test(JSON.stringify([args.filter ?? null, args.sort ?? null]));
	const flagsAvailable = !usesFlags || await messageFlagsAvailable(ctx.db);
	const filter = filterToSql(args.filter as Filter | null | undefined, new Set(accessibleIds), ctx.auth.userId, dialect, flagsAvailable);
	const where = filter ? and(condition, filter) : condition;
	const sort = args.sort as Comparator[] | null | undefined;
	const order = [...sortToSql(sort, ctx.auth.userId, dialect, flagsAvailable), tieBreakToSql(sort)];
	const collapse = !!args.collapseThreads;
	const limit = Math.min(Math.max(Number(args.limit ?? LIMITS.maxQueryLimit), 0), LIMITS.maxQueryLimit);
	let position = Number(args.position ?? 0);

	const threadKey = sql<string>`coalesce(${messages.threadId}, ${messages.id})`;
	// The answer follows from the stored messages and labels alone, so it is kept for as long as the state stands still
	// (state-cache.ts). `hasAttachment` reads another table, whose rows arrive after the message's own change.
	const cacheKey = cacheableQuery(args) ? JSON.stringify([args.filter ?? null, args.sort ?? null, collapse]) : null;
	const cached = <T>(part: string, load: () => Promise<T>) => (cacheKey ? cachedForState(ctx, `email-query:v5\n${part}\n${cacheKey}`, load) : load());
	const countTotal = () =>
		cached("total", async () => {
			const [row] = await ctx.db.select({ n: collapse ? countDistinct(threadKey) : count() }).from(messages).where(where);
			return Number(row?.n ?? 0);
		});

	let page: string[];
	let total: number | undefined;
	if (!args.anchor && !collapse) {
		// Plain paging is done in SQL, so neither the page nor the total is bounded.
		if (args.calculateTotal || position < 0) total = await countTotal();
		if (position < 0) position = Math.max(total! + position, 0);
		const offset = position;
		page = await cached(`page:${offset}:${limit}`, async () => {
			const rows = await ctx.db.select({ id: messages.id }).from(messages).where(where).orderBy(...order).limit(limit).offset(offset);
			return rows.map((row) => row.id);
		});
	} else {
		// Anchors and collapsed threads are resolved by materialising the ordered
		// id list up to a bound; positions past it are not reachable this way.
		const allRows = await ctx.db
			.select({ id: messages.id, thread: threadKey })
			.from(messages)
			.where(where)
			.orderBy(...order)
			.limit(MATERIALISED_QUERY_LIMIT);
		let ordered = allRows.map((row) => row.id);
		if (collapse) {
			const seen = new Set<string>();
			ordered = allRows.filter((row) => (seen.has(row.thread) ? false : (seen.add(row.thread), true))).map((row) => row.id);
		}
		if (args.anchor) {
			const index = ordered.indexOf(String(args.anchor));
			if (index < 0) return { type: "anchorNotFound" };
			// An offset that reaches before the first result clamps to 0 (RFC 8620 §5.5).
			position = Math.max(index + Number(args.anchorOffset ?? 0), 0);
		} else if (position < 0) position = Math.max(ordered.length + position, 0);
		page = ordered.slice(position, position + limit);
		if (args.calculateTotal) total = allRows.length < MATERIALISED_QUERY_LIMIT ? ordered.length : await countTotal();
	}

	return {
		accountId: ctx.accountId,
		queryState: await getEmailState(ctx),
		canCalculateChanges: false,
		position,
		ids: page,
		...(total !== undefined ? { total } : {}),
	};
};

export const emailChanges: JmapMethodHandler = async (ctx, args) => emailChangesSince(ctx, args);

export const emailQueryChanges: JmapMethodHandler = async () => {
	return { type: "cannotCalculateChanges" };
};

type DraftAttachment = { blobId?: string; name?: string; type?: string; disposition?: string; cid?: string };

function draftPart(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function draftMediaType(part: Record<string, unknown>) {
	if (part.type === undefined) return "text/plain";
	return typeof part.type === "string" ? part.type.toLowerCase() : null;
}

function draftSubParts(part: Record<string, unknown>): unknown[] | null {
	return part.partId == null && part.blobId == null && Array.isArray(part.subParts) && part.subParts.length
		? part.subParts : null;
}

/** Read a body with optional alternatives, related resources, and file attachments without losing their MIME roles. */
function structuredDraftParts(structure: unknown, bodyValues: Record<string, { value: string }>) {
	const attachments: DraftAttachment[] = [];
	let body = draftPart(structure);
	for (const wrapper of ["multipart/mixed", "multipart/related"]) {
		if (!body) return null;
		if (draftMediaType(body) !== wrapper) continue;
		const children = draftSubParts(body);
		if (!children) return null;
		const related = wrapper === "multipart/related";
		for (const child of children.slice(1)) {
			const part = draftPart(child);
			if (!part || typeof part.blobId !== "string" || part.partId != null || part.subParts != null) return null;
			const mediaType = draftMediaType(part);
			if (!mediaType || mediaType.startsWith("multipart/")) return null;
			const cid = typeof part.cid === "string" ? part.cid : undefined;
			const disposition = typeof part.disposition === "string" ? part.disposition.toLowerCase() : undefined;
			// A related resource needs its CID on the outgoing inline part.
			if (related ? !cid || (disposition && disposition !== "inline") : cid || (disposition && disposition !== "attachment")) return null;
			attachments.push({
				blobId: part.blobId,
				name: typeof part.name === "string" ? part.name : undefined,
				type: typeof part.type === "string" ? part.type : undefined,
				disposition: related ? "inline" : "attachment",
				cid,
			});
		}
		body = draftPart(children[0]);
	}

	if (!body) return null;
	const alternatives = draftMediaType(body) === "multipart/alternative" ? draftSubParts(body) : [body];
	if (!alternatives || alternatives.length > 2) return null;
	let text: string | undefined;
	let html: string | undefined;
	for (const child of alternatives) {
		const part = draftPart(child);
		if (!part) return null;
		const { partId, blobId, subParts, disposition, cid } = part;
		const mediaType = draftMediaType(part);
		if ((mediaType !== "text/plain" && mediaType !== "text/html") || blobId != null || subParts != null || cid != null
			|| (disposition != null && (typeof disposition !== "string" || disposition.toLowerCase() !== "inline"))
			|| typeof partId !== "string"
			|| !Object.hasOwn(bodyValues, partId)) return null;
		const content = bodyValues[partId]?.value;
		if (typeof content !== "string") return null;
		if (mediaType === "text/plain") {
			if (text !== undefined || html !== undefined) return null;
			text = content;
		} else {
			if (html !== undefined) return null;
			html = content;
		}
	}
	return { text, html, attachments };
}

/** Drafts are the only thing a client creates; everything else is a flag, a keyword, or a move. */
async function createDraft(ctx: JmapContext, value: Record<string, unknown>, writable: Map<string, AccessibleMailbox>) {
	const target = resolveDraftsMailbox(value.mailboxIds, new Set(writable.keys()));
	if ("error" in target) return target;
	const mailbox = writable.get(target.mailboxId)!;
	const keywords = parseKeywordInput(value.keywords);
	if ("error" in keywords) return { error: keywords.error };
	const { system, labels: labelKeywords } = splitKeywords(keywords.keywords);
	const answered = system.has(KEYWORD_ANSWERED);
	const forwarded = system.has(KEYWORD_FORWARDED);
	const limit = keywordLimitError({ direction: "outbound", status: "draft", category: null }, system.has(KEYWORD_SEEN), system.has(KEYWORD_FLAGGED), labelKeywords.length, answered, forwarded);
	if (limit) return { error: limit };
	const from = (value.from as EmailAddressObject[] | undefined)?.[0]?.email;
	if (!from) return { error: { type: "invalidProperties", properties: ["from"] } };
	let sender: { fromAddr: string; mailboxId: string };
	try {
		sender = await getAuthorizedSenderAddress(ctx.env, { userId: ctx.auth.userId, from, mailboxId: target.mailboxId });
	} catch (error) {
		return { error: { type: "forbidden", description: error instanceof Error ? error.message : "Cannot send from that address" } };
	}
	const addressList = (list: unknown) =>
		Array.isArray(list) ? joinEmailAddressList((list as EmailAddressObject[]).map((item) => formatEmailAddress(item.email, item.name))) : "";
	const bodyValues = (value.bodyValues ?? {}) as Record<string, { value: string }>;
	const partText = (parts: unknown) => (Array.isArray(parts) && parts[0]?.partId ? bodyValues[parts[0].partId]?.value ?? "" : "");
	const structured = Object.hasOwn(value, "bodyStructure");
	if (structured && ["textBody", "htmlBody", "attachments"].some((key) => Object.hasOwn(value, key))) {
		return { error: { type: "invalidProperties", properties: ["bodyStructure"], description: "Use bodyStructure or the flat body and attachment properties, not both" } };
	}
	const parts = structured ? structuredDraftParts(value.bodyStructure, bodyValues) : {
		text: partText(value.textBody),
		html: partText(value.htmlBody),
		attachments: (value.attachments as DraftAttachment[] | undefined) ?? [],
	};
	if (!parts) return { error: { type: "invalidProperties", properties: ["bodyStructure"], description: "Unsupported or incomplete draft body structure" } };
	if (parts.attachments.length > MAX_ATTACHMENT_COUNT) {
		return { error: { type: "tooLarge", description: `A message can include at most ${MAX_ATTACHMENT_COUNT} attachments` } };
	}
	const references = Array.isArray(value.references) ? (value.references as string[]).join(" ") : null;
	const draftRow = {
		mailboxId: sender.mailboxId,
		fromAddr: sender.fromAddr,
		toAddr: addressList(value.to),
		ccAddr: addressList(value.cc) || null,
		bccAddr: addressList(value.bcc) || null,
		subject: typeof value.subject === "string" ? value.subject : null,
		textBody: parts.text || null,
		htmlBody: parts.html || null,
		inReplyTo: Array.isArray(value.inReplyTo) ? (value.inReplyTo as string[])[0] ?? null : null,
		references,
	};
	if (!structured) {
		for (const part of parts.attachments) {
			if (!part || typeof part !== "object" || typeof part.blobId !== "string" || !part.blobId) {
				return { error: { type: "invalidProperties", properties: ["attachments"], description: "Each attachment needs a blobId" } };
			}
		}
	}
	const uploads: AttachmentContent[] = [];
	const missingBlobs: string[] = [];
	const claimedUploadIds = new Set<string>();
	const maxMb = parts.attachments.length ? await getOutboundAttachmentMaxMb(ctx.env) : 0;
	const adminBytes = maxMb * 1_000_000;
	const maxBytes = Math.min(adminBytes, LIMITS.maxSizeAttachmentsPerEmail);
	const tooLarge = () => ({
		error: {
			type: "tooLarge",
			description: adminBytes < LIMITS.maxSizeAttachmentsPerEmail
				? `Attachments exceed the administrator's ${maxMb} MB outgoing limit`
				: `Attachments exceed maxSizeAttachmentsPerEmail (${LIMITS.maxSizeAttachmentsPerEmail} bytes)`,
		},
	});
	let remainingBytes = maxBytes;
	type UploadSource = { object: NonNullable<Awaited<ReturnType<typeof openUpload>>>; content?: ArrayBuffer };
	const uploadCache = new Map<string, UploadSource | null>();
	for (const part of parts.attachments) {
		const blobId = typeof part.blobId === "string" ? part.blobId : "";
		const blob = blobId ? decodeBlobId(blobId) : null;
		if (!blob || blob.kind !== "up") {
			// Any form of draft attachment (flat or bodyStructure) reports every missing blob id, never drops one.
			if (blobId) missingBlobs.push(blobId);
			continue;
		}
		let cached = uploadCache.get(blob.id);
		if (cached === undefined) {
			const object = await openUpload(ctx, blob.id);
			cached = object ? { object } : null;
			uploadCache.set(blob.id, cached);
		}
		if (!cached) {
			missingBlobs.push(blobId);
			continue;
		}
		const size = cached.content ? cached.content.byteLength : cached.object.size;
		if (size > remainingBytes) {
			if (!cached.content) await cached.object.body?.cancel().catch(() => undefined);
			return tooLarge();
		}
		if (!cached.content) cached.content = await cached.object.arrayBuffer();
		remainingBytes -= cached.content.byteLength;
		claimedUploadIds.add(blob.id);
		uploads.push({
			filename: part.name ?? cached.object.customMetadata?.name ?? "attachment",
			type: part.type ?? cached.object.httpMetadata?.contentType ?? "application/octet-stream",
			content: cached.content,
			disposition: part.disposition === "inline" ? "inline" : "attachment",
			contentId: part.cid ?? null,
		});
	}
	if (missingBlobs.length) return { error: { type: "blobNotFound", notFound: [...new Set(missingBlobs)] } };
	const prepared = await ensureLabelsForKeywords(ctx, mailbox, labelKeywords);
	if ("error" in prepared) return prepared;
	const threadId = await resolveReplyDraftThread(ctx, draftRow.mailboxId, draftRow.inReplyTo, draftRow.references);
	const id = await insertMessage(ctx, {
		...draftRow,
		direction: "outbound",
		status: "draft",
		privateDraft: true,
		read: keywords.present ? system.has(KEYWORD_SEEN) : true,
		starred: system.has(KEYWORD_FLAGGED),
		threadId,
		providerMessageId: null,
		rawR2Key: null,
	});
	if (answered || forwarded) await setMessageFlags(ctx.db, id, { answered, forwarded }, { answered: false, forwarded: false });

	if (uploads.length) {
		try {
			await storeMessageAttachments(ctx.env, id, uploads);
		} catch (error) {
			await ctx.db.delete(messages).where(eq(messages.id, id));
			return { error: { type: "tooLarge", description: error instanceof Error ? error.message : "Attachments rejected" } };
		}
	}
	if (prepared.labels.length) await setMessageLabels(ctx.db, [id], { add: prepared.labels.map((label) => label.id), remove: [] });
	// The draft owns the bytes now; release the uploads it claimed (imports leave theirs until their normal lifetime).
	for (const uploadId of claimedUploadIds) {
		try {
			await deleteUpload(ctx, uploadId);
		} catch (error) {
			console.warn(`Failed to delete claimed JMAP upload ${uploadId}`, error);
		}
	}
	return { id };
}

export type EmailUpdateEnvironment = {
	accessible: Set<string>;
	writable: Set<string>;
	manageable: Set<string>;
	mailboxById: Map<string, AccessibleMailbox>;
	/** A successful submission may turn its own draft into the sent message. */
	allowDraftSend?: boolean;
};

/** RFC 8621 §4.6: only keywords and mailboxIds can change on an Email; anything else is invalidProperties. */
export function invalidEmailUpdateProperties(patch: Record<string, unknown>, id: string): string[] {
	const invalid: string[] = [];
	for (const key of Object.keys(patch)) {
		// RFC 8620 §5.3 allows a server-set property back on an update when its value is unchanged.
		if (key === "id" && patch.id === id) continue;
		if (key === "keywords" || key.startsWith("keywords/") || key === "mailboxIds" || key.startsWith("mailboxIds/")) continue;
		invalid.push(key);
	}
	return invalid;
}

/** `$junk` and `$notjunk` are spam-training triggers, like the web app's Spam and Not spam buttons. */
function junkKeywordIntent(update: KeywordUpdate | null): "spam" | "ham" | null {
	if (!update) return null;
	if (update.whole) {
		if (update.keywords.includes("$junk")) return "spam";
		if (update.keywords.includes("$notjunk")) return "ham";
		return null;
	}
	let intent: "spam" | "ham" | null = null;
	for (const change of update.changes) {
		if (change.keyword === "$junk") intent = change.on ? "spam" : "ham";
		else if (change.keyword === "$notjunk" && change.on) intent = "ham";
	}
	return intent;
}

async function teachSpamFilter(ctx: JmapContext, row: MessageRow, mailboxId: string, classification: "spam" | "ham", manageable: Set<string>): Promise<void> {
	if (row.direction !== "inbound") return;
	const user = (ctx.auth.user ?? { id: ctx.auth.userId }) as SessionUser;
	const access = {
		permission: manageable.has(mailboxId) ? "full_access" : "send_on_behalf",
		canRead: true,
		canSendAs: false,
		canSendOnBehalf: false,
		canManage: manageable.has(mailboxId),
		isOwner: false,
	} as MailboxAccessLevel;
	try {
		await applySpamFeedback(ctx.env, user, row.id, classification, access);
	} catch (error) {
		// Teaching the filter must never undo the move itself.
		console.error(`Failed to record spam feedback for ${row.id}`, error);
	}
}

/** Apply one Email/set update patch to a loaded row. Used by Email/set and by the implicit Email/set after a submission. */
export async function updateEmailRow(
	ctx: JmapContext,
	row: MessageRow,
	patch: Record<string, unknown>,
	env: EmailUpdateEnvironment,
): Promise<{ mailboxIds?: Record<string, boolean> } | { error: JmapSetError }> {
	const invalid = invalidEmailUpdateProperties(patch, row.id);
	if (invalid.length) return { error: { type: "invalidProperties", properties: invalid } };
	if (!row.mailboxId) return { error: { type: "notFound" } };
	if (!env.writable.has(row.mailboxId)) return { error: { type: "forbidden" } };
	const mailboxRequest = parseMailboxPatch(row, patch);
	if (mailboxRequest && "error" in mailboxRequest) return mailboxRequest;
	let move: { set: Partial<MessageRow> } | null = null;
	if (mailboxRequest) {
		const targetRef = decodeMailboxRef(mailboxRequest.targetId);
		if (!targetRef || !env.accessible.has(targetRef.mailboxId)) {
			return { error: { type: "invalidProperties", properties: ["mailboxIds"], description: "Unknown mailbox" } };
		}
		if (targetRef.mailboxId !== row.mailboxId) {
			return { error: { type: "invalidProperties", properties: ["mailboxIds"], description: "Messages cannot move between accounts' mailboxes" } };
		}
		if (targetRef.kind === "account") {
			return { error: { type: "invalidProperties", properties: ["mailboxIds"], description: "Choose a folder or system mailbox" } };
		}
		if (targetRef.kind === "folder" && !(await findFolder(ctx, row.mailboxId, targetRef.folderId))) {
			return { error: { type: "invalidProperties", properties: ["mailboxIds"], description: "Unknown folder" } };
		}
		const ownDraft = (row.status === "draft" || row.status === "template" || row.status === "failed") && row.userId === ctx.auth.userId;
		if (!env.manageable.has(row.mailboxId) && !(env.allowDraftSend && ownDraft)) {
			return { error: { type: "forbidden", description: "Moving mail needs full access to the mailbox" } };
		}
		const planned = planMailboxMove(row, targetRef, { allowDraftSend: env.allowDraftSend });
		if ("error" in planned) return planned;
		move = planned;
	}
	const keywordUpdate = parseKeywordUpdate(patch);
	if (keywordUpdate && "error" in keywordUpdate) return keywordUpdate;
	const junkIntent = junkKeywordIntent(keywordUpdate);
	// Setting $junk/$notjunk moves the message like the Spam / Not spam buttons do.
	if (junkIntent && !move && row.direction === "inbound") {
		const targetRole = junkIntent === "spam" ? "junk" : row.status === "spam" ? "inbox" : null;
		if (targetRole && !(targetRole === "junk" && row.status === "spam") && !(targetRole === "inbox" && row.status !== "spam")) {
			if (!env.manageable.has(row.mailboxId)) return { error: { type: "forbidden", description: "Moving mail needs full access to the mailbox" } };
			const planned = planMailboxMove(row, { kind: "role", mailboxId: row.mailboxId, role: targetRole }, { allowDraftSend: env.allowDraftSend });
			if ("error" in planned) return planned;
			move = planned;
		}
	}
	let labelChange: LabelKeywordPlan | null = null;
	let currentFlags: MessageFlags = { answered: false, forwarded: false };
	if (keywordUpdate) {
		const currentLabels = await labelsOfMessage(ctx, row.id, row.mailboxId);
		const mailbox = env.mailboxById.get(row.mailboxId)!;
		currentFlags = await loadMessageFlagsFor(ctx.db, row.id);
		const planned = await planKeywordUpdate(ctx, row, keywordUpdate, mailbox, currentLabels, currentFlags);
		if ("error" in planned) return planned;
		labelChange = planned;
	}
	const newStatus = (move?.set.status as string | undefined) ?? row.status;
	const training = row.direction === "inbound" && newStatus !== "trash"
		? (row.status !== "spam" && newStatus === "spam") || junkIntent === "spam"
			? "spam" as const
			: row.status === "spam" && newStatus !== "spam" || junkIntent === "ham"
				? "ham" as const
				: null
		: null;
	if (training) await teachSpamFilter(ctx, row, row.mailboxId, training, env.manageable);
	const set: Partial<MessageRow> = {};
	if (labelChange?.read !== undefined) set.read = labelChange.read;
	if (labelChange?.starred !== undefined) set.starred = labelChange.starred;
	if (move) Object.assign(set, move.set);
	if (Object.keys(set).length) await ctx.db.update(messages).set(set).where(eq(messages.id, row.id));
	// A row that turns private disappears for other shared-mailbox readers; their change feeds need a destroyed entry.
	if (set.privateDraft === true && row.privateDraft !== true) await logMessageHidden(ctx.db, row);
	if (labelChange && (labelChange.answered !== undefined || labelChange.forwarded !== undefined)) {
		await setMessageFlags(ctx.db, row.id, {
			...(labelChange.answered !== undefined ? { answered: labelChange.answered } : {}),
			...(labelChange.forwarded !== undefined ? { forwarded: labelChange.forwarded } : {}),
		}, currentFlags);
	}
	if (labelChange && (labelChange.addLabelIds.length || labelChange.removeLabelIds.length)) {
		await setMessageLabels(ctx.db, [row.id], { add: labelChange.addLabelIds, remove: labelChange.removeLabelIds });
	}
	return mailboxRequest?.impliedActual ? { mailboxIds: { [mailboxRequest.targetId]: true } } : {};
}

export const emailSet: JmapMethodHandler = async (ctx, args) => {
	const oldState = await getEmailState(ctx);
	if (args.ifInState && args.ifInState !== oldState) return { type: "stateMismatch" };
	const accessible = await listAccessibleMailboxIdSet(ctx);
	const mailboxRows = await listJmapMailboxes(ctx);
	const mailboxById = new Map(mailboxRows.map((row) => [row.id, row]));
	const writableMailboxes = new Map(mailboxRows.filter((row) => row.permission !== "read_only").map((row) => [row.id, row]));
	const writable = new Set(writableMailboxes.keys());
	// Moving or deleting mail needs full_access, as in the REST routes (canManage); delegates keep flags and drafts.
	const manageable = new Set(mailboxRows.filter((row) => row.permission === "full_access").map((row) => row.id));
	const created = responseMap<unknown>();
	const notCreated = responseMap<unknown>();
	const updated = responseMap<{ mailboxIds: Record<string, boolean> } | null>();
	const notUpdated = responseMap<unknown>();
	const destroyed: string[] = [];
	const notDestroyed = responseMap<unknown>();

	for (const [creationId, value] of Object.entries((args.create ?? {}) as Record<string, Record<string, unknown>>)) {
		if (!isArgumentObject(value)) {
			notCreated[creationId] = { type: "invalidProperties" };
			continue;
		}
		const result = await createDraft(ctx, value, writableMailboxes);
		if ("error" in result) {
			notCreated[creationId] = result.error;
			continue;
		}
		ctx.createdIds[creationId] = result.id;
		const [row] = await loadMessages(ctx, [result.id]);
		created[creationId] = row
			? buildEmailObject(row, [], {
				fetchBodies: false,
				maxBodyValueBytes: 0,
				promotionModes: await promotionModesOf(ctx, [row]),
				labelKeywords: (await labelKeywordsForMessages(ctx, [row.id])).get(row.id),
				flags: (await loadMessageFlags(ctx.db, [row.id])).get(row.id),
			})
			: { id: result.id };
	}

	const updates = Object.entries((args.update ?? {}) as Record<string, Record<string, unknown>>);
	const rows = await loadMessages(ctx, updates.map(([id]) => id));
	const byId = new Map(rows.map((row) => [row.id, row]));
	const updateEnv: EmailUpdateEnvironment = { accessible, writable, manageable, mailboxById };
	for (const [id, patch] of updates) {
		if (!isArgumentObject(patch)) {
			notUpdated[id] = { type: "invalidProperties" };
			continue;
		}
		const row = byId.get(id);
		if (!row || !row.mailboxId) {
			notUpdated[id] = { type: "notFound" };
			continue;
		}
		const result = await updateEmailRow(ctx, row, patch, updateEnv);
		if ("error" in result) notUpdated[id] = result.error;
		else updated[id] = result.mailboxIds ? { mailboxIds: result.mailboxIds } : null;
	}

	// JMAP destroy is permanent; Mailflare keeps a trash, so destroy moves there
	// and a second destroy from Trash deletes the row.
	const destroyIds = (args.destroy ?? []) as string[];
	const destroyRows = await loadMessages(ctx, destroyIds);
	const destroyById = new Map(destroyRows.map((row) => [row.id, row]));
	for (const id of destroyIds) {
		const row = destroyById.get(id);
		if (!row || !row.mailboxId) {
			notDestroyed[id] = { type: "notFound" };
			continue;
		}
		// Delegates may delete their own drafts; anything else needs full_access.
		const ownDraft = (row.status === "draft" || row.status === "template" || row.status === "failed") && row.userId === ctx.auth.userId;
		if (!writable.has(row.mailboxId) || !(manageable.has(row.mailboxId) || ownDraft)) {
			notDestroyed[id] = { type: "forbidden" };
			continue;
		}
		if (row.status === "trash" || row.status === "draft" || row.status === "template" || row.status === "failed") await deleteMessageWithObjects(ctx.env, ctx.db, row.id, row.rawR2Key);
		else await ctx.db.update(messages).set({ status: "trash", folderId: null }).where(eq(messages.id, id));
		destroyed.push(id);
	}

	return {
		accountId: ctx.accountId, oldState, newState: await getEmailState(ctx), destroyed,
		created: { ...created }, updated: { ...updated },
		notCreated: { ...notCreated }, notUpdated: { ...notUpdated }, notDestroyed: { ...notDestroyed },
	};
};

/**
 * Import one uploaded `message/rfc822` blob (RFC 8621 §4.8) into any mailbox the
 * key can write to. Into Drafts it keeps the draft behaviour: raw bytes under
 * `drafts/`, the From must be an allowed sender, and the row is private to its
 * author. Other targets keep the raw bytes under `imports/` and file the
 * message in the system folder or folder named by mailboxIds.
 */
async function importEmail(
	ctx: JmapContext,
	value: Record<string, unknown>,
	writable: Set<string>,
	mailboxById: Map<string, AccessibleMailbox>,
): Promise<{ id: string } | { error: JmapSetError }> {
	const target = resolveImportMailbox(value.mailboxIds, writable);
	if ("error" in target) return target;
	const ref = target.ref;
	if (ref.kind === "account") return { error: { type: "invalidProperties", properties: ["mailboxIds"], description: "Choose a folder or system mailbox" } };
	const mailbox = mailboxById.get(target.mailboxId)!;
	const isDraft = ref.kind === "role" && ref.role === "drafts";
	if (!isDraft && mailbox.permission !== "full_access") {
		return { error: { type: "forbidden", description: "Importing into this mailbox needs full access" } };
	}
	if (ref.kind === "folder" && !(await findFolder(ctx, mailbox.id, ref.folderId))) {
		return { error: { type: "invalidProperties", properties: ["mailboxIds"], description: "Unknown folder" } };
	}
	const keywords = parseKeywordInput(value.keywords);
	if ("error" in keywords) return { error: keywords.error };
	const { system, labels: labelKeywords } = splitKeywords(keywords.keywords);
	let status: string;
	let direction: "inbound" | "outbound";
	let folderId: string | null = null;
	let privateDraft = false;
	if (ref.kind === "folder") {
		status = "received";
		direction = "inbound";
		folderId = ref.folderId;
	} else {
		switch (ref.role) {
			case "drafts":
				status = "draft";
				direction = "outbound";
				privateDraft = true;
				break;
			case "sent":
				status = "sent";
				direction = "outbound";
				break;
			case "inbox":
				status = "received";
				direction = "inbound";
				break;
			case "archive":
				status = "archived";
				direction = "inbound";
				break;
			case "junk":
				status = "spam";
				direction = "inbound";
				break;
			case "trash":
				status = "trash";
				direction = "inbound";
				break;
		}
	}
	const answered = system.has(KEYWORD_ANSWERED);
	const forwarded = system.has(KEYWORD_FORWARDED);
	const limit = keywordLimitError({ direction, status, category: null }, system.has(KEYWORD_SEEN), system.has(KEYWORD_FLAGGED), labelKeywords.length, answered, forwarded);
	if (limit) return { error: limit };

	const blob = typeof value.blobId === "string" ? decodeBlobId(value.blobId) : null;
	if (!blob || blob.kind !== "up") return { error: { type: "blobNotFound", description: "blobId must name an upload from this account" } };
	const upload = await readUpload(ctx, blob.id);
	if (!upload) return { error: { type: "blobNotFound", description: "No such upload" } };
	if (upload.content.byteLength === 0) return { error: { type: "invalidEmail", description: "The blob is empty" } };
	if (upload.content.byteLength > LIMITS.maxSizeUpload) return { error: { type: "tooLarge", description: "The message exceeds maxSizeUpload" } };

	let parsed: Awaited<ReturnType<typeof parseRawMime>>;
	try {
		parsed = await parseRawMime(upload.content);
	} catch (error) {
		return { error: { type: "invalidEmail", description: error instanceof Error ? error.message : "The blob is not a MIME message" } };
	}
	if (!parsed.fromAddr) return { error: { type: "invalidEmail", description: "The message has no From header" } };
	if (parsed.attachments.length > MAX_ATTACHMENT_COUNT) {
		return { error: { type: "tooLarge", description: `A message can include at most ${MAX_ATTACHMENT_COUNT} attachments` } };
	}
	const attachmentBytes = parsed.attachments.reduce((total, attachment) => total + (attachment.content?.byteLength ?? attachment.size ?? 0), 0);
	if (attachmentBytes > LIMITS.maxSizeAttachmentsPerEmail) {
		return { error: { type: "tooLarge", description: `Attachments exceed maxSizeAttachmentsPerEmail (${LIMITS.maxSizeAttachmentsPerEmail} bytes)` } };
	}

	let fromAddr = parsed.fromAddr;
	if (isDraft) {
		try {
			const sender = await getAuthorizedSenderAddress(ctx.env, { userId: ctx.auth.userId, from: parsed.fromAddr, mailboxId: target.mailboxId });
			fromAddr = sender.fromAddr;
		} catch (error) {
			return { error: { type: "forbidden", description: error instanceof Error ? error.message : "Cannot send from that address" } };
		}
	}
	const prepared = await ensureLabelsForKeywords(ctx, mailbox, labelKeywords);
	if ("error" in prepared) return prepared;

	const id = await insertMessage(ctx, {
		userId: isDraft || status === "sent" ? ctx.auth.userId : mailbox.userId,
		mailboxId: mailbox.id,
		direction,
		folderId,
		status,
		privateDraft,
		fromAddr,
		toAddr: parsed.toAddr ?? "",
		ccAddr: parsed.ccAddr,
		bccAddr: parsed.bccAddr,
		subject: parsed.subject,
		textBody: parsed.text,
		htmlBody: parsed.html,
		inReplyTo: parsed.inReplyTo,
		references: parsed.references.length ? parsed.references.join(" ") : null,
		read: system.has(KEYWORD_SEEN),
		starred: system.has(KEYWORD_FLAGGED),
		// Angle brackets are kept, as inbound rows store them.
		providerMessageId: parsed.messageId,
		threadId: await resolveThreadId(ctx.db, {
			mailboxId: mailbox.id,
			messageId: parsed.messageId,
			inReplyTo: parsed.inReplyTo,
			references: parsed.references,
		}),
		rawR2Key: null,
		createdAt: parseReceivedAt(value.receivedAt) ?? parsed.date ?? new Date(),
	});
	if (answered || forwarded) await setMessageFlags(ctx.db, id, { answered, forwarded }, { answered: false, forwarded: false });

	// Nothing may be left half-imported, so the row and the bytes go together.
	let rawR2Key: string | null = null;
	try {
		rawR2Key = isDraft ? await storeRawDraftMime(ctx, id, upload.content) : await storeRawImportMime(ctx, id, upload.content);
		await ctx.db.update(messages).set({ rawR2Key }).where(eq(messages.id, id));
		if (parsed.attachments.length) await storeMessageAttachments(ctx.env, id, parsed.attachments);
		if (prepared.labels.length) await setMessageLabels(ctx.db, [id], { add: prepared.labels.map((label) => label.id), remove: [] });
	} catch (error) {
		try {
			await deleteMessageWithObjects(ctx.env, ctx.db, id, rawR2Key);
		} catch (cleanupError) {
			console.error(`Failed to clean up rejected Email/import message ${id}`, cleanupError);
		}
		return { error: { type: "tooLarge", description: error instanceof Error ? error.message : "Attachments rejected" } };
	}
	// RFC 8621 §4.8: the upload stays readable until its normal lifetime; one upload may feed several imports.
	return { id };
}

export const emailImport: JmapMethodHandler = async (ctx, args) => {
	const oldState = await getEmailState(ctx);
	if (args.ifInState && args.ifInState !== oldState) return { type: "stateMismatch" };
	const emails = (args.emails ?? {}) as Record<string, Record<string, unknown>>;
	if (Object.keys(emails).length > LIMITS.maxObjectsInSet) throw new JmapError("requestTooLarge");
	const mailboxRows = await listJmapMailboxes(ctx);
	const writable = new Set(mailboxRows.filter((row) => row.permission !== "read_only").map((row) => row.id));
	const mailboxById = new Map(mailboxRows.map((row) => [row.id, row]));
	const created = responseMap<unknown>();
	const notCreated = responseMap<unknown>();

	for (const [creationId, value] of Object.entries(emails)) {
		if (!isArgumentObject(value)) {
			notCreated[creationId] = { type: "invalidProperties" };
			continue;
		}
		const result = await importEmail(ctx, value, writable, mailboxById);
		if ("error" in result) {
			notCreated[creationId] = result.error;
			continue;
		}
		ctx.createdIds[creationId] = result.id;
		const [row] = await loadMessages(ctx, [result.id]);
		if (!row) {
			notCreated[creationId] = { type: "serverFail", description: "The imported message could not be read back" };
			continue;
		}
		// The same values Email/get would answer, so the client can act on them straight away.
		const object = buildEmailObject(row, (await loadAttachmentsByMessage(ctx, [row.id])).get(row.id) ?? [], {
			fetchBodies: false,
			maxBodyValueBytes: 0,
			promotionModes: await promotionModesOf(ctx, [row]),
			labelKeywords: (await labelKeywordsForMessages(ctx, [row.id])).get(row.id),
			flags: (await loadMessageFlags(ctx.db, [row.id])).get(row.id),
		});
		created[creationId] = { id: object.id, blobId: object.blobId, threadId: object.threadId, size: object.size };
	}

	return { accountId: ctx.accountId, oldState, newState: await getEmailState(ctx), created: { ...created }, notCreated: { ...notCreated } };
};

export const emailUnsupported = (method: string): JmapMethodHandler => async () => ({ type: "unknownMethod", description: `${method} is not supported` });

/** Thread/get: every message sharing a thread key, oldest first. */
export const threadGet: JmapMethodHandler = async (ctx, args) => {
	const ids = args.ids as string[] | null | undefined;
	if (!ids) throw new JmapError("requestTooLarge", "Thread/get needs an explicit list of ids");
	const { ids: accessible, condition } = await scope(ctx);
	const threadKey = sql<string>`coalesce(${messages.threadId}, ${messages.id})`;
	// Same D1 bound-parameter budget as loadMessages; dedupe so a repeated
	// thread id cannot list its messages twice within one group.
	const batch = Math.max(1, 100 - accessible.length - DRAFT_FILTER_PARAMS);
	const unique = [...new Set(ids)];
	const rows: { id: string; thread: string }[] = [];
	for (let offset = 0; offset < unique.length; offset += batch) {
		rows.push(
			...(await ctx.db
				.select({ id: messages.id, thread: threadKey })
				.from(messages)
				.where(and(condition, inArray(threadKey, unique.slice(offset, offset + batch))))
				.orderBy(asc(messages.createdAt)))
		);
	}
	const grouped = new Map<string, string[]>();
	for (const row of rows) grouped.set(row.thread, [...(grouped.get(row.thread) ?? []), row.id]);
	return {
		accountId: ctx.accountId,
		state: await getEmailState(ctx),
		list: Array.from(grouped, ([id, emailIds]) => ({ id, emailIds })),
		notFound: ids.filter((id) => !grouped.has(id)),
	};
};

export const threadChanges: JmapMethodHandler = async (ctx, args) => threadChangesSince(ctx, args);

/** SearchSnippet/get: the subject and a body excerpt around the first match, with <mark> tags. */
export const searchSnippetGet: JmapMethodHandler = async (ctx, args) => {
	const ids = (args.emailIds as string[]) ?? [];
	const filter = (args.filter ?? {}) as { text?: string; subject?: string; body?: string };
	const term = (filter.text ?? filter.body ?? filter.subject ?? "").trim();
	const rows = await loadMessages(ctx, ids);
	const found = new Set<string>();
	const escape = (value: string) => value.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]!);
	const highlight = (value: string | null) => {
		if (!value) return null;
		if (!term) return escape(value);
		const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "ig");
		return escape(value).replace(re, (match) => `<mark>${match}</mark>`);
	};
	const list = rows.map((row) => {
		found.add(row.id);
		const body = row.textBody ?? row.snippet ?? "";
		let excerpt: string | null = null;
		if (term) {
			const index = body.toLowerCase().indexOf(term.toLowerCase());
			if (index >= 0) excerpt = highlight(body.slice(Math.max(index - 80, 0), index + 160));
		}
		return { emailId: row.id, subject: highlight(row.subject), preview: excerpt };
	});
	return { accountId: ctx.accountId, list, notFound: ids.filter((id) => !found.has(id)) };
};

export { count, desc, mailboxRefCondition, invalidArguments };
