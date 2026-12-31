import { and, count, countDistinct, eq, inArray, sql } from "drizzle-orm";
import { folders, messages } from "@mailflare/plugin-sdk/host/db/schema";
import { createFolder, deleteFolder, FolderError, updateFolder } from "@mailflare/plugin-sdk/host/lib/folders/service";
import { draftsVisibleTo } from "@mailflare/plugin-sdk/host/lib/email/draft-access";
import { LIMITS } from "./constants";
import { invalidArguments } from "./errors";
import { mailboxChangesSince } from "./changes";
import { decodeMailboxRef, encodeMailboxRef, SYSTEM_ROLES } from "./ids";
import { getMailboxState } from "./state";
import { isArgumentObject, responseMap } from "./request-utils";
import { findFolder, listFoldersByMailbox, listJmapMailboxes } from "./access";
import { cachedForState } from "./state-cache";
import type { AccessibleMailbox, Comparator, JmapContext, JmapMethodHandler, JmapSetError, SystemRole } from "./types";

const ROLE_NAMES: Record<SystemRole, string> = {
	inbox: "Inbox",
	sent: "Sent",
	drafts: "Drafts",
	archive: "Archive",
	junk: "Spam",
	trash: "Trash",
};
const ROLE_ORDER: Record<SystemRole, number> = { inbox: 1, drafts: 2, sent: 3, archive: 4, junk: 5, trash: 6 };
/** Own folders start above the six system folders in the numbers a client receives. */
const FOLDER_SORT_BASE = 7;

type Counts = { total: number; unread: number; totalThreads: number; unreadThreads: number };
const ZERO_COUNTS: Counts = { total: 0, unread: 0, totalThreads: 0, unreadThreads: 0 };

/**
 * Per-mailbox tallies in one pass: rows grouped by (mailbox, folder, system
 * role) carry message and thread counts with unread sums.
 */
async function loadCounts(ctx: JmapContext, mailboxIds: string[]): Promise<ReadonlyMap<string, Counts>> {
	// The grouped scan reads every message of the mailboxes, and clients ask for it on every poll.
	// Cached as entries: the stored layer keeps JSON.
	return new Map(await cachedForState(ctx, `mailbox-counts:v4\n${[...mailboxIds].sort().join(",")}`, async () => [...(await scanCounts(ctx, mailboxIds))]));
}

async function scanCounts(ctx: JmapContext, mailboxIds: string[]): Promise<Map<string, Counts>> {
	const result = new Map<string, Counts>();
	if (mailboxIds.length === 0) return result;
	const roleKey = sql<string | null>`case
		when ${messages.folderId} is not null then null
		when ${messages.status} in ('sent', 'queued') then 'sent'
		when ${messages.status} in ('draft', 'template', 'failed') then 'drafts'
		when ${messages.status} = 'received' then 'inbox'
		when ${messages.status} = 'archived' then 'archive'
		when ${messages.status} = 'spam' then 'junk'
		when ${messages.status} = 'trash' then 'trash'
		else null end`;
	const threadKey = sql`coalesce(${messages.threadId}, ${messages.id})`;
	const unreadThread = sql`case when not ${messages.read} and ${messages.direction} = 'inbound' then ${threadKey} end`;
	const visible = and(inArray(messages.mailboxId, mailboxIds), draftsVisibleTo(ctx.auth.userId));
	const [rows, rootRows] = await Promise.all([
		ctx.db
			.select({
				mailboxId: messages.mailboxId,
				folderId: messages.folderId,
				roleKey,
				total: count(),
				unread: sql<number>`sum(case when not ${messages.read} and ${messages.direction} = 'inbound' then 1 else 0 end)`,
				totalThreads: countDistinct(threadKey),
				unreadThreads: countDistinct(unreadThread),
			})
			.from(messages)
			.where(visible)
			.groupBy(messages.mailboxId, messages.folderId, roleKey),
		// The root is one Mailbox: a thread split over several places must count once there, not once per place.
		ctx.db
			.select({
				mailboxId: messages.mailboxId,
				totalThreads: countDistinct(threadKey),
				unreadThreads: countDistinct(unreadThread),
			})
			.from(messages)
			.where(visible)
			.groupBy(messages.mailboxId),
	]);

	const add = (key: string, row: Counts) => {
		const current = result.get(key) ?? { ...ZERO_COUNTS };
		result.set(key, {
			total: current.total + row.total,
			unread: current.unread + row.unread,
			totalThreads: current.totalThreads + row.totalThreads,
			unreadThreads: current.unreadThreads + row.unreadThreads,
		});
	};
	for (const row of rows) {
		if (!row.mailboxId) continue;
		const counts: Counts = {
			total: Number(row.total) || 0,
			unread: Number(row.unread) || 0,
			totalThreads: Number(row.totalThreads) || 0,
			unreadThreads: Number(row.unreadThreads) || 0,
		};
		add(encodeMailboxRef({ kind: "account", mailboxId: row.mailboxId }), counts);
		if (row.folderId) add(encodeMailboxRef({ kind: "folder", mailboxId: row.mailboxId, folderId: row.folderId }), counts);
		else if (row.roleKey && (SYSTEM_ROLES as string[]).includes(row.roleKey)) {
			add(encodeMailboxRef({ kind: "role", mailboxId: row.mailboxId, role: row.roleKey as SystemRole }), counts);
		}
	}
	for (const row of rootRows) {
		if (!row.mailboxId) continue;
		const key = encodeMailboxRef({ kind: "account", mailboxId: row.mailboxId });
		const current = result.get(key) ?? { ...ZERO_COUNTS };
		result.set(key, {
			...current,
			totalThreads: Number(row.totalThreads) || 0,
			unreadThreads: Number(row.unreadThreads) || 0,
		});
	}
	return result;
}

function rights(mailbox: AccessibleMailbox, kind: "account" | "role" | "folder") {
	const canWrite = mailbox.permission !== "read_only";
	const canManage = mailbox.permission === "full_access";
	const canSend = mailbox.permission === "send_as" || mailbox.permission === "send_on_behalf" || mailbox.permission === "full_access";
	return {
		mayReadItems: true,
		mayAddItems: canWrite && kind !== "account",
		mayRemoveItems: canManage,
		maySetSeen: canWrite,
		maySetKeywords: canWrite,
		mayCreateChild: canManage && (kind === "account" || kind === "folder"),
		mayRename: canManage && kind === "folder",
		mayDelete: canManage && kind === "folder",
		maySubmit: canSend,
	};
}

function folderJmapId(mailboxId: string, folderId: string): string {
	return encodeMailboxRef({ kind: "folder", mailboxId, folderId });
}

function folderParentId(mailboxId: string, parentId: string | null): string {
	return parentId ? folderJmapId(mailboxId, parentId) : encodeMailboxRef({ kind: "account", mailboxId });
}

/** Every Mailbox object visible to the account. */
export async function buildAllMailboxes(ctx: JmapContext) {
	const accessible = await listJmapMailboxes(ctx);
	const ids = accessible.map((row) => row.id);
	const [foldersByMailbox, counts] = await Promise.all([listFoldersByMailbox(ctx, ids), loadCounts(ctx, ids)]);
	const list: Array<Record<string, unknown>> = [];

	for (const mailbox of accessible) {
		const address = `${mailbox.localPart}@${mailbox.hostname}`;
		const accountId = encodeMailboxRef({ kind: "account", mailboxId: mailbox.id });
		const accountCounts = counts.get(accountId) ?? ZERO_COUNTS;
		list.push({
			id: accountId,
			name: mailbox.displayName ? `${mailbox.displayName} <${address}>` : address,
			parentId: null,
			role: null,
			sortOrder: 0,
			totalEmails: accountCounts.total,
			unreadEmails: accountCounts.unread,
			totalThreads: accountCounts.totalThreads,
			unreadThreads: accountCounts.unreadThreads,
			myRights: rights(mailbox, "account"),
			isSubscribed: true,
		});
		for (const role of SYSTEM_ROLES) {
			const id = encodeMailboxRef({ kind: "role", mailboxId: mailbox.id, role });
			const c = counts.get(id) ?? ZERO_COUNTS;
			list.push({
				id,
				name: ROLE_NAMES[role],
				parentId: accountId,
				role,
				sortOrder: ROLE_ORDER[role],
				totalEmails: c.total,
				unreadEmails: c.unread,
				totalThreads: c.totalThreads,
				unreadThreads: c.unreadThreads,
				myRights: rights(mailbox, "role"),
				isSubscribed: true,
			});
		}
		for (const folder of foldersByMailbox.get(mailbox.id) ?? []) {
			const id = folderJmapId(mailbox.id, folder.id);
			const c = counts.get(id) ?? ZERO_COUNTS;
			list.push({
				id,
				name: folder.name,
				parentId: folderParentId(mailbox.id, folder.parentId),
				role: null,
				sortOrder: FOLDER_SORT_BASE + folder.sortOrder,
				totalEmails: c.total,
				unreadEmails: c.unread,
				totalThreads: c.totalThreads,
				unreadThreads: c.unreadThreads,
				myRights: rights(mailbox, "folder"),
				isSubscribed: true,
			});
		}
	}
	return list;
}

export const mailboxGet: JmapMethodHandler = async (ctx, args) => {
	const all = await buildAllMailboxes(ctx);
	const ids = args.ids as string[] | null | undefined;
	if (ids !== undefined && ids !== null && (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))) throw invalidArguments("ids must be an array of ids or null");
	if (ids && ids.length > LIMITS.maxObjectsInGet) return { type: "requestTooLarge" };
	const properties = args.properties as string[] | null | undefined;
	const wanted = ids ? all.filter((item) => ids.includes(item.id as string)) : all;
	const found = new Set(wanted.map((item) => item.id as string));
	return {
		accountId: ctx.accountId,
		state: await getMailboxState(ctx),
		list: wanted.map((item) => pick(item, properties)),
		notFound: ids ? ids.filter((id) => !found.has(id)) : [],
	};
};

function compareNames(left: string, right: string): number {
	const a = left.toLowerCase();
	const b = right.toLowerCase();
	return a < b ? -1 : a > b ? 1 : 0;
}

function validateComparators(value: unknown): Comparator[] {
	if (value === undefined || value === null) return [{ property: "sortOrder", isAscending: true }, { property: "name", isAscending: true }];
	if (!Array.isArray(value) || value.some((item) => !isArgumentObject(item) || typeof item.property !== "string")) {
		throw invalidArguments("sort must be an array of comparators");
	}
	for (const item of value as Comparator[]) {
		if (item.property !== "sortOrder" && item.property !== "name") throw invalidArguments(`Cannot sort mailboxes by ${item.property}`);
	}
	return value.length ? (value as Comparator[]) : [{ property: "sortOrder", isAscending: true }, { property: "name", isAscending: true }];
}

export const mailboxQuery: JmapMethodHandler = async (ctx, args) => {
	const all = await buildAllMailboxes(ctx);
	if (args.filter !== undefined && args.filter !== null && !isArgumentObject(args.filter)) throw invalidArguments("filter must be an object");
	const filter = (args.filter ?? {}) as Record<string, unknown>;
	for (const key of ["name", "role", "parentId", "hasAnyRole", "isSubscribed"]) {
		if (!(key in filter)) continue;
		const value = filter[key];
		if (key === "name" && typeof value !== "string") throw invalidArguments("name filter must be a string");
		if (key === "role" && value !== null && typeof value !== "string") throw invalidArguments("role filter must be a string or null");
		if (key === "parentId" && value !== null && typeof value !== "string") throw invalidArguments("parentId filter must be an id or null");
		if ((key === "hasAnyRole" || key === "isSubscribed") && typeof value !== "boolean") throw invalidArguments(`${key} filter must be a boolean`);
	}
	const matches = (item: Record<string, unknown>) => {
		if ("parentId" in filter && item.parentId !== filter.parentId) return false;
		if (typeof filter.name === "string" && !String(item.name).toLowerCase().includes(filter.name.toLowerCase())) return false;
		if ("role" in filter && item.role !== filter.role) return false;
		if (typeof filter.hasAnyRole === "boolean" && (item.role !== null) !== filter.hasAnyRole) return false;
		if (typeof filter.isSubscribed === "boolean" && item.isSubscribed !== filter.isSubscribed) return false;
		return true;
	};

	const compare = (a: Record<string, unknown>, b: Record<string, unknown>) => {
		for (const item of comparators) {
			const raw = item.property === "sortOrder" ? Number(a.sortOrder) - Number(b.sortOrder) : compareNames(String(a.name), String(b.name));
			if (raw !== 0) return item.isAscending === false ? -raw : raw;
		}
		const byName = compareNames(String(a.name), String(b.name));
		if (byName !== 0) return byName;
		return compareNames(String(a.id), String(b.id));
	};
	const comparators = validateComparators(args.sort);

	let rows = all.filter(matches);
	if (args.filterAsTree) {
		const matched = new Set(rows.map((item) => item.id as string));
		const byId = new Map(all.map((item) => [item.id as string, item]));
		rows = rows.filter((item) => {
			const seen = new Set<string>();
			let parentId = item.parentId as string | null;
			while (parentId) {
				if (seen.has(parentId)) return false;
				seen.add(parentId);
				if (!matched.has(parentId)) return false;
				parentId = (byId.get(parentId)?.parentId as string | null) ?? null;
			}
			return true;
		});
	}
	let ordered: Array<Record<string, unknown>>;
	if (args.sortAsTree) {
		const byId = new Map(all.map((item) => [item.id as string, item]));
		const children = new Map<string | null, Array<Record<string, unknown>>>();
		for (const item of all) {
			const rawParent = typeof item.parentId === "string" ? item.parentId : null;
			const parent = rawParent && byId.has(rawParent) ? rawParent : null;
			const list = children.get(parent) ?? [];
			list.push(item);
			children.set(parent, list);
		}
		const treeOrdered: Array<Record<string, unknown>> = [];
		const seen = new Set<string>();
		const visit = (parent: string | null) => {
			for (const item of [...(children.get(parent) ?? [])].sort(compare)) {
				const id = item.id as string;
				if (seen.has(id)) continue;
				seen.add(id);
				treeOrdered.push(item);
				visit(id);
			}
		};
		visit(null);
		for (const item of [...all].sort(compare)) {
			if (seen.has(item.id as string)) continue;
			seen.add(item.id as string);
			treeOrdered.push(item);
		}
		const order = new Map(treeOrdered.map((item, index) => [item.id as string, index]));
		ordered = [...rows].sort((a, b) => order.get(a.id as string)! - order.get(b.id as string)!);
	} else {
		ordered = [...rows].sort(compare);
	}

	const position = Math.max(Number(args.position ?? 0), 0);
	const limit = args.limit == null ? ordered.length : Math.max(Number(args.limit), 0);
	return {
		accountId: ctx.accountId,
		queryState: await getMailboxState(ctx),
		canCalculateChanges: false,
		position,
		ids: ordered.slice(position, position + limit).map((item) => item.id),
		total: ordered.length,
	};
};

export const mailboxChanges: JmapMethodHandler = async (ctx, args) => mailboxChangesSince(ctx, args);

function folderErrorToSet(error: unknown, parentField = true): JmapSetError {
	if (error instanceof FolderError) {
		if (error.code === "name_taken") return { type: "invalidProperties", properties: ["name"], description: "A folder with that name already exists" };
		if (error.code === "name_invalid") return { type: "invalidProperties", properties: ["name"], description: error.message };
		if (error.code === "too_many") return { type: "overQuota", description: error.message };
		if (error.code === "too_deep" || error.code === "loop" || (error.code === "not_found" && parentField)) {
			return { type: "invalidProperties", properties: ["parentId"], description: error.message };
		}
		if (error.code === "not_found") return { type: "notFound" };
	}
	throw error;
}

function validSortOrder(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 2 ** 31 ? value : null;
}

function resolveCreationRef(ctx: JmapContext, id: string): string {
	if (!id.startsWith("#")) return id;
	const resolved = ctx.createdIds[id.slice(1)];
	return resolved ?? id;
}

async function resolveParent(ctx: JmapContext, accessible: AccessibleMailbox[], value: unknown): Promise<{ mailbox: AccessibleMailbox; parentId: string | null } | { error: JmapSetError }> {
	if (typeof value !== "string") return { error: { type: "invalidProperties", properties: ["parentId"], description: "A folder needs a parent mailbox or folder" } };
	const id = resolveCreationRef(ctx, value);
	if (id.startsWith("#")) return { error: { type: "invalidProperties", properties: ["parentId"], description: "Unknown parent mailbox" } };
	const ref = decodeMailboxRef(id);
	if (!ref) return { error: { type: "invalidProperties", properties: ["parentId"] } };
	const mailbox = accessible.find((row) => row.id === ref.mailboxId);
	if (!mailbox) return { error: { type: "invalidProperties", properties: ["parentId"], description: "Unknown parent mailbox" } };
	if (mailbox.permission !== "full_access") return { error: { type: "forbidden" } };
	if (ref.kind === "account") return { mailbox, parentId: null };
	if (ref.kind !== "folder") return { error: { type: "invalidProperties", properties: ["parentId"], description: "Folders live under a mailbox or another folder" } };
	const folder = await findFolder(ctx, mailbox.id, ref.folderId);
	if (!folder) return { error: { type: "invalidProperties", properties: ["parentId"], description: "Unknown parent folder" } };
	return { mailbox, parentId: folder.id };
}

function folderMailboxObject(mailbox: AccessibleMailbox, folder: { id: string; name: string; parentId: string | null; sortOrder: number }) {
	return {
		id: folderJmapId(mailbox.id, folder.id),
		name: folder.name,
		parentId: folderParentId(mailbox.id, folder.parentId),
		role: null,
		sortOrder: FOLDER_SORT_BASE + folder.sortOrder,
		totalEmails: 0,
		unreadEmails: 0,
		totalThreads: 0,
		unreadThreads: 0,
		myRights: rights(mailbox, "folder"),
		isSubscribed: true,
	};
}

/** Folders can be created, renamed, moved, sorted and removed; system mailboxes cannot. */
export const mailboxSet: JmapMethodHandler = async (ctx, args) => {
	const oldState = await getMailboxState(ctx);
	if (args.ifInState && args.ifInState !== oldState) return { type: "stateMismatch" };
	const accessible = await listJmapMailboxes(ctx);
	const created = responseMap<unknown>();
	const notCreated = responseMap<unknown>();
	const updated = responseMap<null>();
	const notUpdated = responseMap<unknown>();
	const destroyed: string[] = [];
	const notDestroyed = responseMap<unknown>();

	const pendingCreates = new Map(Object.entries((args.create ?? {}) as Record<string, Record<string, unknown>>));
	while (pendingCreates.size > 0) {
		let progressed = false;
		for (const [creationId, value] of pendingCreates) {
			if (!isArgumentObject(value)) {
				notCreated[creationId] = { type: "invalidProperties" };
				pendingCreates.delete(creationId);
				progressed = true;
				continue;
			}
			if (value.parentId !== undefined && typeof value.parentId === "string" && value.parentId.startsWith("#") && !Object.hasOwn(ctx.createdIds, value.parentId.slice(1))) {
				if (pendingCreates.has(value.parentId.slice(1))) continue;
				notCreated[creationId] = { type: "invalidProperties", properties: ["parentId"], description: "Unknown parent mailbox" };
				pendingCreates.delete(creationId);
				progressed = true;
				continue;
			}
			pendingCreates.delete(creationId);
			progressed = true;
			const unknown = Object.keys(value).filter((key) => !["name", "parentId", "sortOrder", "role", "isSubscribed"].includes(key));
			if (unknown.length) {
				notCreated[creationId] = { type: "invalidProperties", properties: unknown };
				continue;
			}
			if (value.isSubscribed !== undefined && typeof value.isSubscribed !== "boolean") {
				notCreated[creationId] = { type: "invalidProperties", properties: ["isSubscribed"] };
				continue;
			}
			if (value.role !== undefined && value.role !== null) {
				notCreated[creationId] = { type: "invalidProperties", properties: ["role"] };
				continue;
			}
			const name = typeof value.name === "string" ? value.name.trim() : "";
			if (!name || name.length > 80) {
				notCreated[creationId] = { type: "invalidProperties", properties: ["name"] };
				continue;
			}
			let sortOrder: number | undefined;
			if (value.sortOrder !== undefined) {
				const parsed = validSortOrder(value.sortOrder);
				if (parsed === null) {
					notCreated[creationId] = { type: "invalidProperties", properties: ["sortOrder"] };
					continue;
				}
				sortOrder = parsed;
			}
			const parent = await resolveParent(ctx, accessible, value.parentId);
			if ("error" in parent) {
				notCreated[creationId] = parent.error;
				continue;
			}
			try {
				let folder = await createFolder(ctx.db, {
					mailboxId: parent.mailbox.id,
					userId: parent.mailbox.userId,
					name,
					parentId: parent.parentId,
				});
				if (sortOrder !== undefined) folder = await updateFolder(ctx.db, folder.id, { sortOrder });
				const jmapId = folderJmapId(parent.mailbox.id, folder.id);
				ctx.createdIds[creationId] = jmapId;
				created[creationId] = folderMailboxObject(parent.mailbox, folder);
			} catch (error) {
				notCreated[creationId] = folderErrorToSet(error);
			}
		}
		if (!progressed) {
			for (const [creationId] of pendingCreates) {
				notCreated[creationId] = { type: "invalidProperties", properties: ["parentId"], description: "Unknown parent mailbox" };
			}
			break;
		}
	}

	for (const [key, patch] of Object.entries((args.update ?? {}) as Record<string, Record<string, unknown>>)) {
		if (!isArgumentObject(patch)) {
			notUpdated[key] = { type: "invalidProperties" };
			continue;
		}
		const id = resolveCreationRef(ctx, key);
		const ref = decodeMailboxRef(id);
		const mailbox = ref ? accessible.find((row) => row.id === ref.mailboxId) : undefined;
		if (!ref || !mailbox) {
			notUpdated[key] = { type: "notFound" };
			continue;
		}
		const keys = Object.keys(patch);
		if (keys.some((item) => item.includes("/"))) {
			notUpdated[key] = { type: "invalidPatch", description: "Mailbox properties are not nested" };
			continue;
		}
		const systemNoop = ["isSubscribed", "role", "id", "totalEmails", "unreadEmails", "totalThreads", "unreadThreads", "myRights"];
		if (ref.kind !== "folder") {
			const changes = keys.filter((item) => !systemNoop.includes(item) || (item === "role" && patch.role !== null) || (item === "id" && patch.id !== id));
			if (changes.length) notUpdated[key] = { type: "forbidden", description: "System mailboxes cannot be changed" };
			else updated[key] = null;
			continue;
		}
		const folder = await findFolder(ctx, mailbox.id, ref.folderId);
		if (!folder) {
			notUpdated[key] = { type: "notFound" };
			continue;
		}
		const unknown = keys.filter((item) => !["name", "parentId", "sortOrder", "isSubscribed", "role", "id", "totalEmails", "unreadEmails", "totalThreads", "unreadThreads", "myRights"].includes(item));
		if (unknown.length) {
			notUpdated[key] = { type: "invalidProperties", properties: unknown };
			continue;
		}
		if (patch.role !== undefined && patch.role !== null) {
			notUpdated[key] = { type: "invalidProperties", properties: ["role"] };
			continue;
		}
		if (patch.id !== undefined && patch.id !== id) {
			notUpdated[key] = { type: "invalidProperties", properties: ["id"] };
			continue;
		}
		const changes: { name?: string; parentId?: string | null; sortOrder?: number } = {};
		if (patch.name !== undefined) {
			if (typeof patch.name !== "string" || !patch.name.trim()) {
				notUpdated[key] = { type: "invalidProperties", properties: ["name"] };
				continue;
			}
			changes.name = patch.name.trim();
		}
		if (patch.sortOrder !== undefined) {
			const sortOrder = validSortOrder(patch.sortOrder);
			if (sortOrder === null) {
				notUpdated[key] = { type: "invalidProperties", properties: ["sortOrder"] };
				continue;
			}
			changes.sortOrder = sortOrder;
		}
		if (patch.parentId !== undefined) {
			if (typeof patch.parentId !== "string") {
				notUpdated[key] = { type: "invalidProperties", properties: ["parentId"], description: "A folder lives under a mailbox or another folder" };
				continue;
			}
			const parentIdValue = resolveCreationRef(ctx, patch.parentId);
			const parentRef = typeof patch.parentId === "string" && !parentIdValue.startsWith("#") ? decodeMailboxRef(parentIdValue) : null;
			if (!parentRef || parentRef.mailboxId !== mailbox.id) {
				notUpdated[key] = { type: "invalidProperties", properties: ["parentId"] };
				continue;
			}
			if (parentRef.kind === "account") {
				if (mailbox.permission !== "full_access") {
					notUpdated[key] = { type: "forbidden" };
					continue;
				}
				changes.parentId = null;
			} else if (parentRef.kind === "folder") {
				const target = await findFolder(ctx, mailbox.id, parentRef.folderId);
				if (!target) {
					notUpdated[key] = { type: "invalidProperties", properties: ["parentId"], description: "Unknown parent folder" };
					continue;
				}
				if (target.id === folder.id) {
					notUpdated[key] = { type: "invalidProperties", properties: ["parentId"], description: "A folder cannot be inside itself" };
					continue;
				}
				if (mailbox.permission !== "full_access") {
					notUpdated[key] = { type: "forbidden" };
					continue;
				}
				changes.parentId = target.id;
			} else {
				notUpdated[key] = { type: "invalidProperties", properties: ["parentId"] };
				continue;
			}
		}
		if (Object.keys(changes).length === 0) {
			updated[key] = null;
			continue;
		}
		if (mailbox.permission !== "full_access") {
			notUpdated[key] = { type: "forbidden" };
			continue;
		}
		try {
			await updateFolder(ctx.db, folder.id, changes);
			updated[key] = null;
		} catch (error) {
			notUpdated[key] = folderErrorToSet(error);
		}
	}

	const candidates: Array<{ rawId: string; mailboxId: string; folderId: string }> = [];
	for (const rawId of (args.destroy ?? []) as string[]) {
		const id = resolveCreationRef(ctx, rawId);
		const ref = decodeMailboxRef(id);
		const mailbox = ref ? accessible.find((row) => row.id === ref.mailboxId) : undefined;
		if (!ref || !mailbox) {
			notDestroyed[rawId] = { type: "notFound" };
			continue;
		}
		if (ref.kind !== "folder" || mailbox.permission !== "full_access") {
			notDestroyed[rawId] = { type: "forbidden" };
			continue;
		}
		// The folder id comes from the client: it must belong to the mailbox the permission was checked on.
		if (!(await findFolder(ctx, mailbox.id, ref.folderId))) {
			notDestroyed[rawId] = { type: "notFound" };
			continue;
		}
		candidates.push({ rawId, mailboxId: mailbox.id, folderId: ref.folderId });
	}
	// Destroy children before their parents in one call, so [parent, child] works in any order.
	const foldersByMailbox = await listFoldersByMailbox(ctx, [...new Set(candidates.map((item) => item.mailboxId))]);
	const allFolders = [...foldersByMailbox.values()].flat();
	const folderDepth = (mailboxId: string, folderId: string): number => {
		const byId = new Map((foldersByMailbox.get(mailboxId) ?? []).map((folder) => [folder.id, folder]));
		let depth = 0;
		const seen = new Set<string>();
		let current = byId.get(folderId);
		while (current && !seen.has(current.id)) {
			seen.add(current.id);
			depth += 1;
			current = current.parentId ? byId.get(current.parentId) : undefined;
		}
		return depth;
	};
	const ordered = candidates
		.map((item, index) => ({ ...item, index, depth: folderDepth(item.mailboxId, item.folderId) }))
		.sort((left, right) => right.depth - left.depth || left.index - right.index);
	const destroyedIds = new Set<string>();
	const deletedFolders = new Set<string>();
	for (const candidate of ordered) {
		if (deletedFolders.has(candidate.folderId)) {
			notDestroyed[candidate.rawId] = { type: "notFound" };
			continue;
		}
		const folder = allFolders.find((item) => item.id === candidate.folderId && item.mailboxId === candidate.mailboxId);
		if (!folder) {
			notDestroyed[candidate.rawId] = { type: "notFound" };
			continue;
		}
		const [children] = await ctx.db
			.select({ n: count() })
			.from(folders)
			.where(and(eq(folders.parentId, folder.id), eq(folders.mailboxId, candidate.mailboxId)));
		if (Number(children?.n ?? 0) > 0) {
			notDestroyed[candidate.rawId] = { type: "mailboxHasChild" };
			continue;
		}
		const [inUse] = await ctx.db
			.select({ n: count() })
			.from(messages)
			.where(and(eq(messages.folderId, folder.id), eq(messages.mailboxId, candidate.mailboxId)));
		if (Number(inUse?.n ?? 0) > 0 && !args.onDestroyRemoveEmails) {
			notDestroyed[candidate.rawId] = { type: "mailboxHasEmail" };
			continue;
		}
		try {
			await deleteFolder(ctx.db, folder.id, { mailTo: "trash" });
			destroyedIds.add(candidate.rawId);
			deletedFolders.add(folder.id);
		} catch (error) {
			notDestroyed[candidate.rawId] = folderErrorToSet(error, false);
		}
	}
	for (const rawId of (args.destroy ?? []) as string[]) {
		if (destroyedIds.has(rawId)) destroyed.push(rawId);
	}

	return {
		accountId: ctx.accountId,
		oldState,
		newState: await getMailboxState(ctx),
		created: { ...created },
		updated: { ...updated },
		destroyed,
		notCreated: { ...notCreated },
		notUpdated: { ...notUpdated },
		notDestroyed: { ...notDestroyed },
	};
};

export function pick(item: Record<string, unknown>, properties: string[] | null | undefined): Record<string, unknown> {
	if (!properties) return item;
	const result: Record<string, unknown> = { id: item.id };
	for (const key of properties) if (Object.hasOwn(item, key)) result[key] = item[key];
	return result;
}
