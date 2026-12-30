import { aliasedTable, and, asc, desc, eq, exists, gt, gte, inArray, isNotNull, isNull, lt, ne, not, notInArray, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { labels, mailboxPromotionSettings, messageAttachments, messageLabels, messages } from "@mailflare/plugin-sdk/host/db/schema";
import { inFolder, inSystemFolder } from "@mailflare/plugin-sdk/host/lib/messages/place";
import { concatText, containsLike, escapeLike, insensitiveLike as like, matchEverything, matchNothing } from "@mailflare/plugin-sdk/host/db/sql";
import { KEYWORD_DRAFT, KEYWORD_FLAGGED, KEYWORD_PROMOTION, KEYWORD_SEEN } from "./constants";
import { invalidArguments, unsupportedFilter } from "./errors";
import { normalizeMessageId } from "@mailflare/plugin-sdk/host/lib/email/threading";
import { decodeMailboxRef, LABELLESS_STATUSES } from "./ids";
import type { Comparator, Filter, FilterCondition, MailboxRef } from "./types";

function placeOfRole(role: "inbox" | "sent" | "drafts" | "archive" | "junk" | "trash"): "inbox" | "sent" | "drafts" | "archive" | "spam" | "trash" {
	if (role === "junk") return "spam";
	return role;
}

/** The SQL predicate for "is in this JMAP Mailbox". */
export function mailboxRefCondition(ref: MailboxRef): SQL {
	const base = eq(messages.mailboxId, ref.mailboxId);
	if (ref.kind === "account") return base;
	if (ref.kind === "folder") return and(base, inFolder(ref.folderId))!;
	return and(base, inSystemFolder(placeOfRole(ref.role)))!;
}

/**
 * RFC 8621 §4.4.1 `inMailboxOtherThan`: the message is in at least one mailbox that is not listed.
 * `refs` are the listed mailboxes of one address; mail of other addresses always matches.
 */
function outsideMailboxes(mailboxId: string, refs: MailboxRef[]): SQL {
	const base = eq(messages.mailboxId, mailboxId);
	if (refs.some((ref) => ref.kind === "account")) return not(base);
	const listedFolders = refs.flatMap((ref) => (ref.kind === "folder" ? [ref.folderId] : []));
	const listedRoles = refs.flatMap((ref) => (ref.kind === "role" ? [inSystemFolder(placeOfRole(ref.role))] : []));
	const inUnlistedRole = listedRoles.length ? and(sql`${messages.folderId} is null`, not(or(...listedRoles)!)) : sql`${messages.folderId} is null`;
	const inUnlistedFolder = listedFolders.length ? and(sql`${messages.folderId} is not null`, notInArray(messages.folderId, listedFolders)) : sql`${messages.folderId} is not null`;
	return or(not(base), inUnlistedRole, inUnlistedFolder)!;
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

export function keywordCondition(keyword: string, present: boolean, table: MessagesTable = messages): SQL {
	const normalized = typeof keyword === "string" ? keyword.toLowerCase() : "";
	switch (normalized) {
		case KEYWORD_SEEN:
			return present ? or(eq(table.read, true), eq(table.direction, "outbound"))! : and(eq(table.read, false), eq(table.direction, "inbound"))!;
		case KEYWORD_FLAGGED:
			return eq(table.starred, present);
		case KEYWORD_DRAFT:
			return present ? inArray(table.status, ["draft", "template"]) : notInArray(table.status, ["draft", "template"]);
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
export function threadHasMessage(keyword: string, present: boolean, viewerId: string): SQL {
	return exists(
		sql`(SELECT 1 FROM ${messages} AS ${threadPeer} WHERE ${threadPeer.mailboxId} = ${messages.mailboxId} AND coalesce(${threadPeer.threadId}, ${threadPeer.id}) = coalesce(${messages.threadId}, ${messages.id}) AND (${threadPeer.userId} = ${viewerId} OR NOT ${threadPeer.privateDraft}) AND ${keywordCondition(keyword, present, threadPeer)})`,
	);
}

/**
 * RFC 8621 §4.4.1 `header`: `[name]` means the header is present, `[name, value]`
 * that its value equals that string. Only the headers Mailflare keeps as columns
 * can be matched, and Message-IDs compare without their angle brackets because
 * inbound rows store them with and outbound rows without.
 */
function headerCondition(header: string[]): SQL {
	if (!Array.isArray(header) || header.length < 1 || header.length > 2 || typeof header[0] !== "string") {
		throw invalidArguments("header must be [name] or [name, value]");
	}
	const name = header[0].trim().toLowerCase();
	const value = header.length === 2 ? normalizeMessageId(String(header[1])) : null;
	switch (name) {
		case "message-id":
			if (header.length === 1) return isNotNull(messages.providerMessageId);
			return value ? inArray(messages.providerMessageId, [value, `<${value}>`]) : matchNothing;
		case "in-reply-to":
			if (header.length === 1) return isNotNull(messages.inReplyTo);
			return value ? inArray(messages.inReplyTo, [value, `<${value}>`]) : matchNothing;
		case "references":
			if (header.length === 1) return isNotNull(messages.references);
			// The column is the space-joined chain, so pad both sides to match whole ids only.
			return value ? like(concatText(' ', sql`coalesce(${messages.references}, '')`, ' '), `% ${escapeLike(value)} %`) : matchNothing;
		default:
			throw unsupportedFilter(`Cannot filter on the ${header[0]} header`);
	}
}

function requireKeyword(value: unknown, field: string): string {
	if (typeof value !== "string" || value.length === 0) throw invalidArguments(`${field} must be a keyword string`);
	return value;
}

function conditionToSql(condition: FilterCondition, accessible: Set<string>, viewerId: string): SQL[] {
	const parts: SQL[] = [];
	if (condition.inMailbox !== undefined) {
		const ref = decodeMailboxRef(condition.inMailbox);
		if (!ref || !accessible.has(ref.mailboxId)) throw invalidArguments(`Unknown mailbox ${condition.inMailbox}`);
		parts.push(mailboxRefCondition(ref));
	}
	if (condition.inMailboxOtherThan) {
		const listed = new Map<string, MailboxRef[]>();
		for (const id of condition.inMailboxOtherThan) {
			const ref = decodeMailboxRef(id);
			if (ref && accessible.has(ref.mailboxId)) listed.set(ref.mailboxId, [...(listed.get(ref.mailboxId) ?? []), ref]);
		}
		for (const [mailboxId, refs] of listed) parts.push(outsideMailboxes(mailboxId, refs));
	}
	if (condition.before) parts.push(lt(messages.createdAt, new Date(condition.before)));
	if (condition.after) parts.push(gte(messages.createdAt, new Date(condition.after)));
	if (condition.hasKeyword !== undefined) parts.push(keywordCondition(requireKeyword(condition.hasKeyword, "hasKeyword"), true));
	if (condition.notKeyword !== undefined) parts.push(keywordCondition(requireKeyword(condition.notKeyword, "notKeyword"), false));
	// RFC 8621 §4.4.1: the thread keyword conditions look at every message of the thread.
	if (condition.someInThreadHaveKeyword !== undefined) parts.push(threadHasMessage(requireKeyword(condition.someInThreadHaveKeyword, "someInThreadHaveKeyword"), true, viewerId));
	if (condition.allInThreadHaveKeyword !== undefined) parts.push(not(threadHasMessage(requireKeyword(condition.allInThreadHaveKeyword, "allInThreadHaveKeyword"), false, viewerId)));
	if (condition.noneInThreadHaveKeyword !== undefined) parts.push(not(threadHasMessage(requireKeyword(condition.noneInThreadHaveKeyword, "noneInThreadHaveKeyword"), true, viewerId)));
	if (condition.from) parts.push(containsLike(messages.fromAddr, condition.from));
	if (condition.to) parts.push(containsLike(messages.toAddr, condition.to));
	if (condition.cc) parts.push(containsLike(sql`coalesce(${messages.ccAddr}, '')`, condition.cc));
	if (condition.bcc) parts.push(containsLike(sql`coalesce(${messages.bccAddr}, '')`, condition.bcc));
	if (condition.subject) parts.push(containsLike(sql`coalesce(${messages.subject}, '')`, condition.subject));
	if (condition.body) parts.push(or(
		containsLike(sql`coalesce(${messages.textBody}, '')`, condition.body),
		containsLike(sql`coalesce(${messages.htmlBody}, '')`, condition.body),
	)!);
	if (condition.text) {
		const pattern = `%${escapeLike(condition.text)}%`;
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
	if (condition.header) parts.push(headerCondition(condition.header));
	if (condition.hasAttachment !== undefined) {
		const hasOne = exists(
			sql`(SELECT 1 FROM ${messageAttachments} WHERE ${messageAttachments.messageId} = ${messages.id} AND ${messageAttachments.disposition} = 'attachment')`,
		);
		parts.push(condition.hasAttachment ? hasOne : not(hasOne));
	}
	if (condition.minSize !== undefined) parts.push(gte(sql`length(coalesce(${messages.textBody}, '')) + length(coalesce(${messages.htmlBody}, ''))`, condition.minSize));
	if (condition.maxSize !== undefined) parts.push(lt(sql`length(coalesce(${messages.textBody}, '')) + length(coalesce(${messages.htmlBody}, ''))`, condition.maxSize));
	return parts;
}

/** FilterOperator trees become nested AND/OR/NOT; a bare condition is an AND of its fields. */
export function filterToSql(filter: Filter | null | undefined, accessible: Set<string>, viewerId = ""): SQL | undefined {
	if (!filter) return undefined;
	if ("operator" in filter) {
		// An empty condition (`{}`) matches every email, so it stays a child instead of being dropped (RFC 8621 4.4.1).
		const children = (filter.conditions ?? []).map((child) => filterToSql(child, accessible, viewerId) ?? matchEverything);
		if (children.length === 0) return undefined;
		if (filter.operator === "AND") return and(...children);
		if (filter.operator === "OR") return or(...children);
		// RFC 8620 §5.5: NOT matches when none of its conditions match.
		if (filter.operator === "NOT") return not(or(...children)!);
		throw invalidArguments(`Unknown operator ${String(filter.operator)}`);
	}
	const parts = conditionToSql(filter, accessible, viewerId);
	return parts.length ? and(...parts) : undefined;
}

export function sortToSql(sort: Comparator[] | null | undefined, viewerId = ""): SQL[] {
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
				return direction(sql`length(coalesce(${messages.textBody}, '')) + length(coalesce(${messages.htmlBody}, ''))`);
			case "hasKeyword":
			case "allInThreadHaveKeyword":
			case "someInThreadHaveKeyword": {
				const keyword = typeof item.keyword === "string" && item.keyword.length ? item.keyword : null;
				if (!keyword) throw invalidArguments(`A keyword is required to sort by ${item.property}`);
				const condition = item.property === "hasKeyword"
					? keywordCondition(keyword, true)
					: item.property === "allInThreadHaveKeyword"
						? not(threadHasMessage(keyword, false, viewerId))
						: threadHasMessage(keyword, true, viewerId);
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
