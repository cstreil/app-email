import { and, asc, eq, inArray } from "drizzle-orm";
import { isMissingTableError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { createLabel, LabelError } from "@mailflare/plugin-sdk/host/lib/labels/service";
import { labels, messageLabels } from "@mailflare/plugin-sdk/host/db/schema";
import { listJmapMailboxes } from "./access";
import type { AccessibleMailbox, JmapContext, JmapSetError } from "./types";

export type JmapLabel = {
	id: string;
	userId: string;
	mailboxId: string;
	name: string;
	color: string;
	keyword: string;
	sortOrder: number;
};

const labelColumns = {
	id: labels.id,
	userId: labels.userId,
	mailboxId: labels.mailboxId,
	name: labels.name,
	color: labels.color,
	keyword: labels.keyword,
	sortOrder: labels.sortOrder,
};

export function labelObject(label: JmapLabel) {
	return {
		id: label.id,
		mailboxId: label.mailboxId,
		name: label.name,
		color: label.color,
		keyword: label.keyword.toLowerCase(),
		sortOrder: label.sortOrder,
	};
}

/** Labels of each Mailflare mailbox, in their stored order. */
export async function listLabelsByMailbox(ctx: JmapContext, mailboxIds: string[]): Promise<Map<string, JmapLabel[]>> {
	const result = new Map<string, JmapLabel[]>();
	if (mailboxIds.length === 0) return result;
	try {
		const rows = await ctx.db
			.select(labelColumns)
			.from(labels)
			.where(inArray(labels.mailboxId, mailboxIds))
			.orderBy(asc(labels.sortOrder), asc(labels.name));
		for (const row of rows) {
			const list = result.get(row.mailboxId) ?? [];
			list.push(row);
			result.set(row.mailboxId, list);
		}
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
	}
	return result;
}

/** Default label order shared by Label/get and Label/query: mailbox order, sortOrder, name, id. */
export function compareLabels(left: JmapLabel, right: JmapLabel, mailboxOrder: ReadonlyMap<string, number>): number {
	const byMailbox = (mailboxOrder.get(left.mailboxId) ?? 0) - (mailboxOrder.get(right.mailboxId) ?? 0);
	if (byMailbox !== 0) return byMailbox;
	if (left.sortOrder !== right.sortOrder) return left.sortOrder - right.sortOrder;
	const byName = left.name.localeCompare(right.name);
	if (byName !== 0) return byName;
	return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/** Every label in the account's accessible mailboxes. */
export async function listAccessibleLabels(ctx: JmapContext): Promise<JmapLabel[]> {
	const mailboxes = await listJmapMailboxes(ctx);
	const byMailbox = await listLabelsByMailbox(ctx, mailboxes.map((mailbox) => mailbox.id));
	const order = new Map(mailboxes.map((mailbox, index) => [mailbox.id, index]));
	return mailboxes.flatMap((mailbox) => byMailbox.get(mailbox.id) ?? []).sort((a, b) => compareLabels(a, b, order));
}

/** Keyword strings of each message's own labels, by message id. Never expands to siblings of a thread. */
export async function labelKeywordsForMessages(ctx: JmapContext, messageIds: string[]): Promise<Map<string, string[]>> {
	const result = new Map<string, string[]>();
	const unique = [...new Set(messageIds)];
	if (unique.length === 0) return result;
	try {
		for (let offset = 0; offset < unique.length; offset += 90) {
			const rows = await ctx.db
				.select({ messageId: messageLabels.messageId, keyword: labels.keyword })
				.from(messageLabels)
				.innerJoin(labels, and(eq(labels.id, messageLabels.labelId), eq(labels.mailboxId, messageLabels.mailboxId)))
				.where(inArray(messageLabels.messageId, unique.slice(offset, offset + 90)));
			for (const row of rows) {
				const list = result.get(row.messageId) ?? [];
				const keyword = row.keyword.toLowerCase();
				if (!list.includes(keyword)) list.push(keyword);
				result.set(row.messageId, list);
			}
		}
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
	}
	return result;
}

/** Label records currently on one message (its own labels and mailbox). */
export async function labelsOfMessage(ctx: JmapContext, messageId: string, mailboxId: string): Promise<JmapLabel[]> {
	try {
		return await ctx.db
			.select(labelColumns)
			.from(messageLabels)
			.innerJoin(labels, and(eq(labels.id, messageLabels.labelId), eq(labels.mailboxId, messageLabels.mailboxId)))
			.where(and(eq(messageLabels.messageId, messageId), eq(messageLabels.mailboxId, mailboxId), eq(labels.mailboxId, mailboxId)));
	} catch (error) {
		if (isMissingTableError(error)) return [];
		throw error;
	}
}

/** One accessible label by id. */
export async function findAccessibleLabel(ctx: JmapContext, id: string): Promise<JmapLabel | null> {
	const mailboxIds = new Set((await listJmapMailboxes(ctx)).map((mailbox) => mailbox.id));
	if (mailboxIds.size === 0) return null;
	try {
		const [row] = await ctx.db.select(labelColumns).from(labels).where(eq(labels.id, id)).limit(1);
		return row && mailboxIds.has(row.mailboxId) ? row : null;
	} catch (error) {
		if (isMissingTableError(error)) return null;
		throw error;
	}
}

/**
 * The label with this keyword in the mailbox, created from the keyword when
 * none has it. Keywords are stored lowercase, as JMAP requires.
 */
export async function ensureLabelForKeyword(
	ctx: JmapContext,
	mailbox: Pick<AccessibleMailbox, "id" | "userId" | "permission">,
	keyword: string,
): Promise<{ label: JmapLabel } | { error: JmapSetError }> {
	const existing = await labelsByKeyword(ctx, mailbox.id);
	const found = existing.get(keyword);
	if (found) return { label: found };
	if (mailbox.permission !== "full_access") {
		return { error: { type: "forbidden", description: "Creating a label needs full access to the mailbox" } };
	}
	const takenNames = new Set([...existing.values()].map((label) => label.name.trim().toLowerCase()));
	const maxName = 80;
	const baseName = (keyword.length > maxName ? keyword.slice(0, maxName).trimEnd() : keyword) || "label";
	let name = baseName;
	for (let suffix = 2; takenNames.has(name.toLowerCase()); suffix += 1) {
		const tail = ` (${suffix})`;
		name = `${baseName.slice(0, maxName - tail.length).trimEnd()}${tail}`;
	}
	try {
		const created = await createLabel(ctx.db, { mailboxId: mailbox.id, userId: mailbox.userId, name, keyword });
		return { label: { ...created, keyword: created.keyword.toLowerCase() } };
	} catch (error) {
		if (error instanceof LabelError) {
			if (error.code === "keyword_taken") {
				const again = await labelsByKeyword(ctx, mailbox.id);
				const raced = again.get(keyword);
				if (raced) return { label: raced };
			}
			if (error.code === "too_many") return { error: { type: "overQuota", description: error.message } };
			return { error: { type: "invalidProperties", properties: ["keywords"], description: `Cannot create a label for keyword ${keyword}: ${error.message}` } };
		}
		throw error;
	}
}

async function labelsByKeyword(ctx: JmapContext, mailboxId: string): Promise<Map<string, JmapLabel>> {
	const rows = await listLabelsByMailbox(ctx, [mailboxId]);
	return new Map((rows.get(mailboxId) ?? []).map((label) => [label.keyword.toLowerCase(), label]));
}
