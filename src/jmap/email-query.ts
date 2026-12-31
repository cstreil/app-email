import { aliasedTable, and, asc, desc, eq, exists, gt, gte, inArray, isNotNull, isNull, lt, ne, not, notInArray, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { dialectOf } from "@mailflare/plugin-sdk/host/db/introspect";
import { labels, mailboxPromotionSettings, messageAttachments, messageFlags, messageLabels, messages } from "@mailflare/plugin-sdk/host/db/schema";
import { inFolder, inSystemFolder } from "@mailflare/plugin-sdk/host/lib/messages/place";
import { concatText, containsLike, escapeLike, inList, insensitiveLike as like, matchEverything, matchNothing } from "@mailflare/plugin-sdk/host/db/sql";
import { KEYWORD_ANSWERED, KEYWORD_DRAFT, KEYWORD_FLAGGED, KEYWORD_FORWARDED, KEYWORD_PROMOTION, KEYWORD_SEEN } from "./constants";
import { invalidArguments, unsupportedFilter } from "./errors";
import { normalizeMessageId } from "@mailflare/plugin-sdk/host/lib/email/threading";
import { decodeMailboxRef, LABELLESS_STATUSES } from "./ids";
import type { Comparator, Filter, FilterCondition, MailboxRef } from "./types";

type Dialect = ReturnType<typeof dialectOf>;

function placeOfRole(role: "inbox" | "sent" | "drafts" | "archive" | "junk" | "trash"): "inbox" | "sent" | "drafts" | "archive" | "spam" | "trash" {
	if (role === "junk") return "spam";
	return role;
}

/** The SQL predicate for "is in this JMAP Mailbox". */
export function mailboxRefCondition(ref: MailboxRef): SQL {
	const base = eq(messages.mailboxId, ref.mailboxId);
	if (ref.kind === "account") return base;
	if (ref.kind === "folder") return and(base, inFolder(ref.folderId))!;
	// Failed outbound rows were never sent. JMAP shows them in Drafts with $draft, never in Sent.
	if (ref.role === "sent") return and(base, isNull(messages.folderId), inArray(messages.status, ["sent", "queued"]))!;
	if (ref.role === "drafts") return and(base, isNull(messages.folderId), inArray(messages.status, ["draft", "template", "failed"]))!;
	return and(base, inSystemFolder(placeOfRole(ref.role)))!;
}

/**
 * RFC 8621 §4.4.1 `inMailboxOtherThan`: the message must be in at least one Mailbox
 * that is not listed. A message is in exactly one JMAP Mailbox, so it matches when
 * none of the listed mailbox ids is the place it is in. Mail of other Mailflare
 * mailboxes, drafts and folder mail of the same mailbox all stay in the result
 * unless their own place is listed.
 */
function outsideMailboxes(ids: unknown, accessible: Set<string>): SQL | undefined {
	if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) throw invalidArguments("inMailboxOtherThan must be an array of mailbox ids");
	const listed: SQL[] = [];
	for (const id of ids as string[]) {
		const ref = decodeMailboxRef(id);
		// An id that is unknown or outside the key's scope cannot be the place of any visible message.
		if (!ref || !accessible.has(ref.mailboxId)) continue;
		listed.push(mailboxRefCondition(ref));
	}
	return listed.length ? not(or(...listed)!) : undefined;
}

type MessagesTable = typeof messages;

/** Whether the row's mailbox has Promotions turned on. */
const promotionsOn = (table: MessagesTable) => exists(sql`(SELECT 1 FROM ${mailboxPromotionSettings} WHERE ${mailboxPromotionSettings.mailboxId} = ${table.mailboxId} AND ${mailboxPromotionSettings.mode} <> 'off')`);

const showsLabelsOf = (table: MessagesTable) => notInArray(table.status, [...LABELLESS_STATUSES]);

/** A label keyword is a label row of the same mailbox with that keyword, shown only where labels show. */
function labelKeywordCondition(keyword: string, present: boolean, table: MessagesTable): SQL {
	const has = inArray(
		table.id,
		sql`(SELECT ${messageLabels.messageId} FROM ${messageLabels} INNER JOIN ${labels} ON ${labels.id} = ${messageLabels.labelId} AND ${labels.mailboxId} = ${messageLabels.mailboxId} WHERE lower(${labels.keyword}) = ${keyword})`,
	);
	return present ? and(showsLabelsOf(table), has)! : or(not(showsLabelsOf(table)), not(has))!;
}

export function keywordCondition(keyword: string, present: boolean, table: MessagesTable = messages, flagsAvailable = true): SQL {
	const normalized = typeof keyword === "string" ? keyword.toLowerCase() : "";
	switch (normalized) {
		case KEYWORD_SEEN:
			return present ? or(eq(table.read, true), eq(table.direction, "outbound"))! : and(eq(table.read, false), eq(table.direction, "inbound"))!;
		case KEYWORD_FLAGGED:
			return eq(table.starred, present);
		case KEYWORD_ANSWERED:
		case KEYWORD_FORWARDED: {
			if (!flagsAvailable) return present ? matchNothing : matchEverything;
			const column = normalized === KEYWORD_ANSWERED ? messageFlags.answered : messageFlags.forwarded;
			const has = exists(sql`(SELECT 1 FROM ${messageFlags} WHERE ${messageFlags.messageId} = ${table.id} AND ${column})`);
			return present ? has : not(has);
		}
		case KEYWORD_DRAFT: {
			// A draft keeps its $draft keyword while it sits in Trash so it can be restored to Drafts.
			// Failed outbound rows were never sent, so JMAP treats them as drafts too.
			const isDraft = or(inArray(table.status, ["draft", "template", "failed"]), and(eq(table.status, "trash"), eq(table.privateDraft, true)))!;
			return present ? isDraft : not(isDraft);
		}
		case KEYWORD_PROMOTION:
			// `primary` (a manual move to Inbox) counts as absent, like an unclassified row, and so does everything in a mailbox whose mode is off.
			return present ? and(eq(table.category, "promotions"), promotionsOn(table))! : or(isNull(table.category), ne(table.category, "promotions"), not(promotionsOn(table)))!;
		default:
			if (!normalized || normalized.startsWith("$")) {
				// Keywords this server does not store are never set.
				return present ? matchNothing : matchEverything;
			}
			return labelKeywordCondition(normalized, present, table);
	}
}

const threadPeer = aliasedTable(messages, "thread_peer");

/** Whether another message of this one's thread (itself included) has, or lacks, the keyword. Other users' private drafts do not count: a reader must not learn they exist. */
export function threadHasMessage(keyword: string, present: boolean, viewerId: string, flagsAvailable = true): SQL {
	return exists(
		sql`(SELECT 1 FROM ${messages} AS ${threadPeer} WHERE ${threadPeer.mailboxId} = ${messages.mailboxId} AND coalesce(${threadPeer.threadId}, ${threadPeer.id}) = coalesce(${messages.threadId}, ${messages.id}) AND (${threadPeer.userId} = ${viewerId} OR NOT ${threadPeer.privateDraft}) AND ${keywordCondition(keyword, present, threadPeer, flagsAvailable)})`,
	);
}

/**
 * RFC 8621 §4.4.1 `header`: `[name]` means the header is present, `[name, value]`
 * that its value equals that string without regard to case. Only the headers
 * Mailflare keeps as columns can be matched, and Message-IDs compare without
 * their angle brackets because inbound rows store them with and outbound rows
 * without.
 */
function headerCondition(header: string[]): SQL {
	if (!Array.isArray(header) || header.length < 1 || header.length > 2 || typeof header[0] !== "string" || (header.length === 2 && typeof header[1] !== "string")) {
		throw invalidArguments("header must be [name] or [name, value]");
	}
	const name = header[0].trim().toLowerCase();
	const value = header.length === 2 ? normalizeMessageId(header[1])?.toLowerCase() ?? null : null;
	switch (name) {
		case "message-id":
			if (header.length === 1) return isNotNull(messages.providerMessageId);
			return value ? inArray(sql<string>`lower(${messages.providerMessageId})`, [value, `<${value}>`]) : matchNothing;
		case "in-reply-to":
			if (header.length === 1) return isNotNull(messages.inReplyTo);
			return value ? inArray(sql<string>`lower(${messages.inReplyTo})`, [value, `<${value}>`]) : matchNothing;
		case "references":
			if (header.length === 1) return isNotNull(messages.references);
			// The column is the space-joined chain, so pad both sides to match whole ids only.
			return value ? like(sql`lower(${concatText(' ', sql`coalesce(${messages.references}, '')`, ' ')})`, `% ${escapeLike(value)} %`) : matchNothing;
		default:
			throw unsupportedFilter(`Cannot filter on the ${header[0]} header`);
	}
}

const SUPPORTED_CONDITIONS = new Set([
	"inMailbox", "inMailboxOtherThan", "before", "after", "minSize", "maxSize",
	"hasKeyword", "notKeyword", "allInThreadHaveKeyword", "someInThreadHaveKeyword", "noneInThreadHaveKeyword",
	"text", "from", "to", "cc", "bcc", "subject", "body", "hasAttachment", "header",
]);

/** Octets of a text column in UTF-8, matching `Email/get.size` on all three dialects. */
function utf8Octets(column: SQL, dialect: Dialect): SQL {
	if (dialect === "postgres") return sql`octet_length(coalesce(${column}, ''))`;
	if (dialect === "mysql") return sql`length(coalesce(${column}, ''))`;
	return sql`length(cast(coalesce(${column}, '') as blob))`;
}

/** The `size` property of `Email/get` as a SQL expression: bodies in UTF-8 octets plus live attachment sizes. */
export function emailSizeSql(dialect: Dialect = "sqlite"): SQL {
	const bodyBytes = sql`(${utf8Octets(sql`${messages.textBody}`, dialect)} + ${utf8Octets(sql`${messages.htmlBody}`, dialect)})`;
	const attachmentBytes = sql`coalesce((SELECT sum(${messageAttachments.size}) FROM ${messageAttachments} WHERE ${messageAttachments.messageId} = ${messages.id} AND ${messageAttachments.trashedAt} is null), 0)`;
	return sql`(${bodyBytes} + ${attachmentBytes})`;
}

function requireKeyword(value: unknown, field: string): string {
	if (typeof value !== "string" || value.length === 0) throw invalidArguments(`${field} must be a keyword string`);
	return value;
}

function textCondition(value: unknown, field: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw invalidArguments(`${field} must be a string`);
	return value || undefined;
}

function dateCondition(value: unknown, field: string): Date | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !value.trim()) throw invalidArguments(`${field} must be a UTC date`);
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) throw invalidArguments(`${field} must be a UTC date`);
	return date;
}

function sizeCondition(value: unknown, field: string): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw invalidArguments(`${field} must be an unsigned integer`);
	return value;
}

function conditionToSql(condition: FilterCondition, accessible: Set<string>, viewerId: string, dialect: Dialect, flagsAvailable: boolean): SQL[] {
	for (const key of Object.keys(condition)) {
		if (!SUPPORTED_CONDITIONS.has(key)) throw unsupportedFilter(`Unsupported filter condition: ${key}`);
	}
	if (condition.inMailbox !== undefined && typeof condition.inMailbox !== "string") throw invalidArguments("inMailbox must be a mailbox id");
	if (condition.hasAttachment !== undefined && typeof condition.hasAttachment !== "boolean") throw invalidArguments("hasAttachment must be a boolean");
	const parts: SQL[] = [];
	if (condition.inMailbox !== undefined) {
		const ref = decodeMailboxRef(condition.inMailbox);
		if (!ref || !accessible.has(ref.mailboxId)) throw invalidArguments(`Unknown mailbox ${condition.inMailbox}`);
		parts.push(mailboxRefCondition(ref));
	}
	if (condition.inMailboxOtherThan !== undefined) {
		const outside = outsideMailboxes(condition.inMailboxOtherThan, accessible);
		if (outside) parts.push(outside);
	}
	const before = dateCondition(condition.before, "before");
	if (before) parts.push(lt(messages.createdAt, before));
	const after = dateCondition(condition.after, "after");
	if (after) parts.push(gte(messages.createdAt, after));
	if (condition.hasKeyword !== undefined) parts.push(keywordCondition(requireKeyword(condition.hasKeyword, "hasKeyword"), true, messages, flagsAvailable));
	if (condition.notKeyword !== undefined) parts.push(keywordCondition(requireKeyword(condition.notKeyword, "notKeyword"), false, messages, flagsAvailable));
	// RFC 8621 §4.4.1: the thread keyword conditions look at every message of the thread.
	if (condition.someInThreadHaveKeyword !== undefined) parts.push(threadHasMessage(requireKeyword(condition.someInThreadHaveKeyword, "someInThreadHaveKeyword"), true, viewerId, flagsAvailable));
	if (condition.allInThreadHaveKeyword !== undefined) parts.push(not(threadHasMessage(requireKeyword(condition.allInThreadHaveKeyword, "allInThreadHaveKeyword"), false, viewerId, flagsAvailable)));
	if (condition.noneInThreadHaveKeyword !== undefined) parts.push(not(threadHasMessage(requireKeyword(condition.noneInThreadHaveKeyword, "noneInThreadHaveKeyword"), true, viewerId, flagsAvailable)));
	const from = textCondition(condition.from, "from");
	if (from) parts.push(containsLike(messages.fromAddr, from));
	const to = textCondition(condition.to, "to");
	if (to) parts.push(containsLike(messages.toAddr, to));
	const cc = textCondition(condition.cc, "cc");
	if (cc) parts.push(containsLike(sql`coalesce(${messages.ccAddr}, '')`, cc));
	const bcc = textCondition(condition.bcc, "bcc");
	if (bcc) parts.push(containsLike(sql`coalesce(${messages.bccAddr}, '')`, bcc));
	const subject = textCondition(condition.subject, "subject");
	if (subject) parts.push(containsLike(sql`coalesce(${messages.subject}, '')`, subject));
	const body = textCondition(condition.body, "body");
	if (body) parts.push(or(
		containsLike(sql`coalesce(${messages.textBody}, '')`, body),
		containsLike(sql`coalesce(${messages.htmlBody}, '')`, body),
	)!);
	const text = textCondition(condition.text, "text");
	if (text) {
		const pattern = `%${escapeLike(text)}%`;
		parts.push(
			or(
				like(sql`coalesce(${messages.subject}, '')`, pattern),
				like(messages.fromAddr, pattern),
				like(messages.toAddr, pattern),
				like(sql`coalesce(${messages.ccAddr}, '')`, pattern),
				like(sql`coalesce(${messages.textBody}, '')`, pattern),
				like(sql`coalesce(${messages.snippet}, '')`, pattern),
			)!,
		);
	}
	if (condition.header !== undefined) parts.push(headerCondition(condition.header));
	if (condition.hasAttachment !== undefined) {
		const hasOne = exists(
			sql`(SELECT 1 FROM ${messageAttachments} WHERE ${messageAttachments.messageId} = ${messages.id} AND ${messageAttachments.disposition} = 'attachment')`,
		);
		parts.push(condition.hasAttachment ? hasOne : not(hasOne));
	}
	const minSize = sizeCondition(condition.minSize, "minSize");
	if (minSize !== undefined) parts.push(gte(emailSizeSql(dialect), minSize));
	const maxSize = sizeCondition(condition.maxSize, "maxSize");
	if (maxSize !== undefined) parts.push(lt(emailSizeSql(dialect), maxSize));
	return parts;
}

/** FilterOperator trees become nested AND/OR/NOT; a bare condition is an AND of its fields. */
export function filterToSql(filter: Filter | null | undefined, accessible: Set<string>, viewerId = "", dialect: Dialect = "sqlite", flagsAvailable = true): SQL | undefined {
	if (filter === null || filter === undefined) return undefined;
	if (typeof filter !== "object" || Array.isArray(filter)) throw invalidArguments("filter must be an object or null");
	if ("operator" in filter) {
		// Validate the operator before empty conditions: an unknown operator must never behave like a match-all.
		if (filter.operator !== "AND" && filter.operator !== "OR" && filter.operator !== "NOT") {
			throw invalidArguments(`Unknown operator ${String(filter.operator)}`);
		}
		if (!Array.isArray(filter.conditions)) throw invalidArguments("conditions must be an array");
		// An empty condition (`{}`) matches every email, so it stays a child instead of being dropped (RFC 8621 4.4.1).
		const children = filter.conditions.map((child) => filterToSql(child, accessible, viewerId, dialect, flagsAvailable) ?? matchEverything);
		if (children.length === 0) return undefined;
		if (filter.operator === "AND") return and(...children);
		if (filter.operator === "OR") return or(...children);
		// RFC 8620 §5.5: NOT matches when none of its conditions match.
		return not(or(...children)!);
	}
	const parts = conditionToSql(filter, accessible, viewerId, dialect, flagsAvailable);
	return parts.length ? and(...parts) : undefined;
}

export function sortToSql(sort: Comparator[] | null | undefined, viewerId = "", dialect: Dialect = "sqlite", flagsAvailable = true): SQL[] {
	const comparators = sort && sort.length ? sort : [{ property: "receivedAt", isAscending: false }];
	return comparators.map((item) => {
		// RFC 8620 §5.5: isAscending defaults to true when omitted.
		const direction = item.isAscending === false ? desc : asc;
		switch (item.property) {
			case "receivedAt":
			case "sentAt":
				return direction(messages.createdAt);
			case "subject":
				return direction(messages.subject);
			case "from":
				return direction(messages.fromAddr);
			case "to":
				return direction(messages.toAddr);
			case "size":
				return direction(emailSizeSql(dialect));
			case "hasKeyword":
			case "allInThreadHaveKeyword":
			case "someInThreadHaveKeyword": {
				const keyword = typeof item.keyword === "string" && item.keyword.length ? item.keyword : null;
				if (!keyword) throw invalidArguments(`A keyword is required to sort by ${item.property}`);
				const condition = item.property === "hasKeyword"
					? keywordCondition(keyword, true, messages, flagsAvailable)
					: item.property === "allInThreadHaveKeyword"
						? not(threadHasMessage(keyword, false, viewerId, flagsAvailable))
						: threadHasMessage(keyword, true, viewerId, flagsAvailable);
				return direction(sql`case when ${condition} then 1 else 0 end`);
			}
			default:
				throw invalidArguments(`Cannot sort by ${item.property}`);
		}
	});
}

/**
 * The id breaks ties, so OFFSET pages are stable on databases (PostgreSQL) that return equal rows in any
 * order. It runs in the direction of the last comparator: the page indexes end in `created_at DESC, id DESC`,
 * so "newest first" then comes straight off the index. With the id ascending SQLite sorts each run of equal
 * timestamps itself and reads every row of the page twice, which D1 bills.
 */
export function tieBreakToSql(sort: Comparator[] | null | undefined): SQL {
	const last = sort && sort.length ? sort[sort.length - 1] : { isAscending: false };
	return last.isAscending === false ? desc(messages.id) : asc(messages.id);
}

export { gt };
