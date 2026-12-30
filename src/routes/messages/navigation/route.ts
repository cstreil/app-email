import { NextResponse } from "next/server";
import { and, asc, count, desc, eq, gt, inArray, isNull, lt, lte, notInArray, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AppDatabase } from "@mailflare/plugin-sdk/host/db";
import { scheduledMessageCondition } from "@mailflare/plugin-sdk/host/lib/email/scheduled";
import { draftsVisibleTo } from "@mailflare/plugin-sdk/host/lib/email/draft-access";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { messages } from "@mailflare/plugin-sdk/host/db/schema";
import { getCurrentUser } from "@mailflare/plugin-sdk/host/lib/auth/cookies";
import { getEnv } from "@mailflare/plugin-sdk/host/lib/cloudflare";
import { categoryScopeCondition } from "@mailflare/plugin-sdk/host/lib/promotions/settings";
import { hasLabelId, inLabelView } from "@mailflare/plugin-sdk/host/lib/labels/conditions";
import { inFolder, inSystemFolder } from "@mailflare/plugin-sdk/host/lib/messages/place";
import { buildSearchConditionsForScope } from "@mailflare/plugin-sdk/host/lib/search/conditions";
import { getRequestTimeZone } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { getMailboxAccessLevel, listAccessibleMailboxIds } from "@mailflare/plugin-sdk/host/lib/mailboxes/access";
import { scopeUnifiedMailboxes } from "@mailflare/plugin-sdk/host/lib/plugins/host";
import type { MessageFolder } from "@mailflare/plugin-sdk/host/hooks/types";
import type { MessageNavigationEntry } from "@mailflare/plugin-sdk/host/app/api/messages/navigation/types";
import { appGate } from "@mailflare/plugin-sdk/host/lib/apps/gate";

const folders: MessageFolder[] = ["inbox", "promotions", "starred", "snoozed", "sent", "scheduled", "archived", "spam", "trash"];

async function getHandler(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

	const params = new URL(request.url).searchParams;
	const folder = params.get("folder") as MessageFolder | null;
	if (!folder || !folders.includes(folder)) {
		return NextResponse.json({ error: "Invalid folder" }, { status: 400 });
	}

	const mailboxId = params.get("mailboxId");
	const folderId = params.get("folderId");
	const labelId = params.get("labelId");
	const grouped = params.get("group") === "thread";
	const around = params.get("around");
	const query = params.get("q")?.trim();
	const title = params.get("title")?.trim();
	const read = params.get("read");
	const starred = params.get("starred");
	const listFilter = params.get("filter");
	const windowSize = Math.min(Math.max(Number(params.get("limit") ?? 250) || 250, 25), 1000);
	// Messages read since the unread-filtered list loaded stay in it until the filter changes; older clients send none.
	const keepIds = [...new Set((params.get("keep") ?? "").split(",").map((id) => id.trim()).filter(Boolean))].slice(-40);
	if (folder === "promotions" && folderId) return NextResponse.json({ error: "Invalid folder" }, { status: 400 });
	const db = getDb(env);
	const conditions: SQL[] = [];
	// The mailboxes the request can see: the promotions modes below are looked up for exactly these.
	let scope: string[] = [];
	if (mailboxId) {
		const access = await getMailboxAccessLevel(db, user, mailboxId);
		if (!access?.canRead) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
		conditions.push(eq(messages.mailboxId, mailboxId));
		scope = [mailboxId];
	} else {
		const accessibleIds = await scopeUnifiedMailboxes(env, user, await listAccessibleMailboxIds(db, user));
		scope = accessibleIds;
		conditions.push(accessibleIds.length > 0
			? inArray(messages.mailboxId, accessibleIds)
			: eq(messages.userId, user.id));
	}

	conditions.push(draftsVisibleTo(user.id));

	if (labelId) {
		conditions.push(hasLabelId(labelId), inLabelView);
	} else if (folder === "inbox") {
		if (!folderId) {
			conditions.push(inSystemFolder("inbox"));
			conditions.push(or(isNull(messages.snoozedUntil), lte(messages.snoozedUntil, new Date()))!);
			// Same predicate as the list, so reader prev/next never steps onto a row the list hides.
			const hidden = await categoryScopeCondition(db, scope, "inbox");
			if (hidden) conditions.push(hidden);
		}
	} else if (folder === "promotions") {
		conditions.push(inSystemFolder("inbox"));
		conditions.push(or(isNull(messages.snoozedUntil), lte(messages.snoozedUntil, new Date()))!);
		conditions.push((await categoryScopeCondition(db, scope, "promotions"))!);
	} else if (folder === "starred") {
		conditions.push(eq(messages.starred, true));
		conditions.push(notInArray(messages.status, ["trash", "spam"]));
	} else if (folder === "snoozed") {
		conditions.push(inSystemFolder("inbox"));
		conditions.push(gt(messages.snoozedUntil, new Date()));
	} else if (folder === "sent") {
		conditions.push(inSystemFolder("sent"));
		conditions.push(eq(messages.status, "sent"), eq(messages.direction, "outbound"));
	} else if (folder === "scheduled") {
		conditions.push(scheduledMessageCondition(db));
	} else {
		conditions.push(inSystemFolder(folder === "archived" ? "archive" : folder as "drafts" | "spam" | "trash"));
	}
	if (folderId) conditions.push(inFolder(folderId));
	// Keep previous/next inside the filtered list: same filter and search conditions as the list route.
	if (starred === "true" && folder !== "starred") {
		conditions.push(eq(messages.starred, true));
		conditions.push(notInArray(messages.status, ["trash", "spam"]));
	}
	if (listFilter === "unread" || read === "unread") {
		conditions.push(keepIds.length > 0
			? or(eq(messages.read, false), inArray(messages.id, keepIds))!
			: eq(messages.read, false));
	}
	if (listFilter === "read" || read === "read") conditions.push(eq(messages.read, true));
	if (listFilter === "starred") conditions.push(eq(messages.starred, true));
	if (query || title) {
		conditions.push(...await buildSearchConditionsForScope(db, title ? `${query ?? ""} subject:"${title}"` : query ?? "", {
			timeZone: getRequestTimeZone(request, user.timeZone),
			mailboxIds: scope,
		}));
	}

	const { rows, hasNewer, hasOlder, total, position } = await loadNavigationRows(db, conditions, around, grouped, windowSize);

	const entries: MessageNavigationEntry[] = [];
	if (grouped) {
		const byThread = new Map<string, MessageNavigationEntry>();
		for (const row of rows) {
			const key = row.threadId ?? row.id;
			const unread = row.direction === "inbound" && !row.read;
			const existing = byThread.get(key);
			if (existing) existing.unread ||= unread;
			else byThread.set(key, { id: row.id, unread });
		}
		// push(...spread) passes each entry as an argument and RangeErrors on
		// large folders (~100k+ messages); append in a loop instead.
		for (const entry of byThread.values()) entries.push(entry);
	} else {
		for (const row of rows) {
			entries.push({ id: row.id, unread: row.direction === "inbound" && !row.read });
		}
	}

	return NextResponse.json({ messages: entries, hasNewer, hasOlder, total, position });
}

const NAV_COLUMNS = {
	id: messages.id,
	read: messages.read,
	direction: messages.direction,
	threadId: messages.threadId,
};

type NavigationRow = {
	id: string;
	read: boolean;
	direction: "inbound" | "outbound";
	threadId: string | null;
};

type NavigationRows = {
	rows: NavigationRow[];
	hasNewer: boolean;
	hasOlder: boolean;
	total: number;
	/** 1-based position of the `around` entry in the whole list. */
	position?: number;
};

async function loadNavigationRows(
	db: AppDatabase,
	conditions: SQL[],
	around: string | null,
	grouped: boolean,
	windowSize: number,
): Promise<NavigationRows> {
	const base = and(...conditions);
	// Conversation rows count once per thread; single rows count once per message.
	const entriesCount = grouped
		? sql<number>`count(distinct coalesce(${messages.threadId}, ${messages.id}))`
		: count();
	const fullList = async (): Promise<NavigationRows> => {
		const rows = await db
			.select(NAV_COLUMNS)
			.from(messages)
			.where(base)
			.orderBy(desc(messages.createdAt), desc(messages.id));
		const total = grouped ? new Set(rows.map((row) => row.threadId ?? row.id)).size : rows.length;
		return { rows, hasNewer: false, hasOlder: false, total };
	};
	if (!around) return fullList();

	const [anchor] = await db
		.select({ id: messages.id, createdAt: messages.createdAt })
		.from(messages)
		.where(and(base, eq(messages.id, around)))
		.limit(1);
	if (!anchor) return fullList();

	const newer = or(
		gt(messages.createdAt, anchor.createdAt),
		and(eq(messages.createdAt, anchor.createdAt), gt(messages.id, anchor.id)),
	)!;
	const olderOrAnchor = or(
		lt(messages.createdAt, anchor.createdAt),
		and(eq(messages.createdAt, anchor.createdAt), lte(messages.id, anchor.id)),
	)!;
	const [newerRows, olderRows, totalRows, newerCountRows] = await Promise.all([
		db.select(NAV_COLUMNS).from(messages)
			.where(and(base, newer))
			.orderBy(asc(messages.createdAt), asc(messages.id))
			.limit(windowSize + 1),
		db.select(NAV_COLUMNS).from(messages)
			.where(and(base, olderOrAnchor))
			.orderBy(desc(messages.createdAt), desc(messages.id))
			.limit(windowSize + 2),
		db.select({ total: entriesCount }).from(messages).where(base),
		db.select({ total: entriesCount }).from(messages).where(and(base, newer)),
	]);
	const hasNewer = newerRows.length > windowSize;
	const hasOlder = olderRows.length > windowSize + 1;
	const nearerNewer = hasNewer ? newerRows.slice(0, windowSize) : newerRows;
	const nearerOlder = hasOlder ? olderRows.slice(0, windowSize + 1) : olderRows;
	const total = Number(totalRows[0]?.total ?? 0);
	const position = Number(newerCountRows[0]?.total ?? 0) + 1;
	// Newest-first: newer rows reversed, the anchor, then older rows.
	return {
		rows: [...nearerNewer.reverse(), ...nearerOlder],
		hasNewer,
		hasOlder,
		total,
		position,
	};
}

export const GET = appGate("app-email", getHandler);
