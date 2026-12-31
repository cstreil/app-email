import { KEYWORD_ANSWERED, KEYWORD_FLAGGED, KEYWORD_FORWARDED, KEYWORD_SEEN, LIMITS } from "./constants";
import { ensureLabelForKeyword, type JmapLabel } from "./labels";
import { splitKeywords, type KeywordUpdate } from "./keywords";
import type { AccessibleMailbox, JmapContext, JmapSetError } from "./types";
import type { MessageFlags } from "@mailflare/plugin-sdk/host/lib/email/message-flags";

type MessageKeywordRow = {
	id: string;
	mailboxId: string | null;
	direction: string;
	status: string;
	read: boolean;
	starred: boolean;
	category: string | null;
	privateDraft?: boolean;
};

export type LabelKeywordPlan = {
	read?: boolean;
	starred?: boolean;
	answered?: boolean;
	forwarded?: boolean;
	addLabelIds: string[];
	removeLabelIds: string[];
	finalLabelKeywords: string[];
};

export type KeywordPlanResult = LabelKeywordPlan | { error: JmapSetError };

function keywordCount(
	row: Pick<MessageKeywordRow, "direction" | "status" | "category" | "privateDraft">,
	read: boolean,
	starred: boolean,
	labelKeywords: number,
	answered: boolean,
	forwarded: boolean,
): number {
	let count = labelKeywords;
	if (read || row.direction === "outbound") count += 1;
	if (starred) count += 1;
	if (answered) count += 1;
	if (forwarded) count += 1;
	if (row.status === "draft" || row.status === "template" || row.status === "failed" || (row.status === "trash" && row.privateDraft)) count += 1;
	if (row.category === "promotions") count += 1;
	return count;
}

export function keywordLimitError(
	row: Pick<MessageKeywordRow, "direction" | "status" | "category" | "privateDraft">,
	read: boolean,
	starred: boolean,
	labelKeywords: number,
	answered = false,
	forwarded = false,
): JmapSetError | null {
	return keywordCount(row, read, starred, labelKeywords, answered, forwarded) > LIMITS.maxKeywordsPerEmail
		? { type: "tooManyKeywords", description: `A message can have at most ${LIMITS.maxKeywordsPerEmail} keywords` }
		: null;
}

/** The label records for a create or import keyword list, creating missing labels. */
export async function ensureLabelsForKeywords(ctx: JmapContext, mailbox: Pick<AccessibleMailbox, "id" | "userId" | "permission">, keywords: string[]): Promise<{ labels: JmapLabel[] } | { error: JmapSetError }> {
	const labels: JmapLabel[] = [];
	for (const keyword of keywords) {
		const ensured = await ensureLabelForKeyword(ctx, mailbox, keyword);
		if ("error" in ensured) return ensured;
		labels.push(ensured.label);
	}
	return { labels };
}

/**
 * Apply a whole `keywords` set or `keywords/<keyword>` patches to one message:
 * system flags map to the message flags and columns, label keywords create
 * missing labels, and other system keywords like $junk are handled by the caller.
 */
export async function planKeywordUpdate(
	ctx: JmapContext,
	row: MessageKeywordRow,
	update: KeywordUpdate,
	mailbox: Pick<AccessibleMailbox, "id" | "userId" | "permission">,
	currentLabels: JmapLabel[],
	currentFlags: MessageFlags = { answered: false, forwarded: false },
): Promise<KeywordPlanResult> {
	const currentByKeyword = new Map(currentLabels.map((label) => [label.keyword.toLowerCase(), label]));
	let read: boolean | undefined;
	let starred: boolean | undefined;
	let answered: boolean | undefined;
	let forwarded: boolean | undefined;
	const target = new Set<string>();

	if (update.whole) {
		const split = splitKeywords(update.keywords);
		read = split.system.has(KEYWORD_SEEN);
		starred = split.system.has(KEYWORD_FLAGGED);
		answered = split.system.has(KEYWORD_ANSWERED);
		forwarded = split.system.has(KEYWORD_FORWARDED);
		if (row.status === "trash" || row.status === "spam") {
			for (const keyword of currentByKeyword.keys()) target.add(keyword);
		}
		for (const keyword of split.labels) target.add(keyword);
	} else {
		for (const keyword of currentByKeyword.keys()) target.add(keyword);
		for (const change of update.changes) {
			if (change.keyword === KEYWORD_SEEN) read = change.on;
			else if (change.keyword === KEYWORD_FLAGGED) starred = change.on;
			else if (change.keyword === KEYWORD_ANSWERED) answered = change.on;
			else if (change.keyword === KEYWORD_FORWARDED) forwarded = change.on;
			else if (change.keyword.startsWith("$")) continue;
			else if (change.on) target.add(change.keyword);
			else target.delete(change.keyword);
		}
	}

	const finalLabelKeywords = [...target].sort();
	const finalRead = read ?? row.read;
	const finalStarred = starred ?? row.starred;
	const finalAnswered = answered ?? currentFlags.answered;
	const finalForwarded = forwarded ?? currentFlags.forwarded;
	const limit = keywordLimitError(row, finalRead, finalStarred, finalLabelKeywords.length, finalAnswered, finalForwarded);
	if (limit) return { error: limit };

	const addLabelIds: string[] = [];
	const removeLabelIds: string[] = [];
	for (const keyword of finalLabelKeywords) {
		if (currentByKeyword.has(keyword)) continue;
		const ensured = await ensureLabelForKeyword(ctx, mailbox, keyword);
		if ("error" in ensured) return ensured;
		if (!currentLabels.some((label) => label.id === ensured.label.id)) addLabelIds.push(ensured.label.id);
	}
	for (const [keyword, label] of currentByKeyword) {
		if (!target.has(keyword)) removeLabelIds.push(label.id);
	}

	return {
		...(read !== undefined && read !== row.read ? { read } : {}),
		...(starred !== undefined && starred !== row.starred ? { starred } : {}),
		...(answered !== undefined && answered !== currentFlags.answered ? { answered } : {}),
		...(forwarded !== undefined && forwarded !== currentFlags.forwarded ? { forwarded } : {}),
		addLabelIds,
		removeLabelIds,
		finalLabelKeywords,
	};
}
