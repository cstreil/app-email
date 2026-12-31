import { and, asc, eq, inArray } from "drizzle-orm";
import { folders, mailboxes } from "@mailflare/plugin-sdk/host/db/schema";
import { listAccessibleMailboxes } from "@mailflare/plugin-sdk/host/lib/mailboxes/access";
import { isMissingColumnError } from "@mailflare/plugin-sdk/host/lib/database-errors";
import { getMailboxDomainAddresses, listMailboxReceivingProviders } from "@mailflare/plugin-sdk/host/lib/mailboxes/domain-addresses";
import { TRUSTED_AUTHSERV_ID } from "@mailflare/plugin-sdk/host/lib/spam/analyzers/authentication";
import type { AccessibleMailbox, JmapContext } from "./types";

/** Every Mailflare mailbox the key's user can read, in a JMAP-shaped record. */
export function listJmapMailboxes(ctx: JmapContext): Promise<AccessibleMailbox[]> {
	if (ctx.memo === null) return loadJmapMailboxes(ctx);
	const memo = (ctx.memo ??= {});
	if (!memo.mailboxes) {
		const pending = loadJmapMailboxes(ctx);
		memo.mailboxes = pending;
		// A failed lookup is retried by the next call instead of failing it too.
		pending.catch(() => {
			if (memo.mailboxes === pending) memo.mailboxes = undefined;
		});
	}
	return memo.mailboxes;
}

async function loadJmapMailboxes(ctx: JmapContext): Promise<AccessibleMailbox[]> {
	const rows = await listAccessibleMailboxes(ctx.db, ctx.auth.user, { receivingProvider: true });
	return rows.filter((row) => !ctx.auth.mailboxIds || ctx.auth.mailboxIds.includes(row.id)).map((row) => ({
		id: row.id,
		userId: row.userId,
		domainId: row.domainId,
		useAllDomains: row.useAllDomains,
		localPart: row.localPart,
		hostname: row.hostname,
		receivingProvider: row.receivingProvider ?? "cloudflare",
		displayName: row.displayName,
		permission: row.permission,
		type: row.type,
		isPrimary: row.isPrimary,
	}));
}

/**
 * `mx.cloudflare.net` when every domain that delivers into the mailboxes this
 * key can see receives through Cloudflare: the mailboxes' own domains and their
 * enabled alias domains. Otherwise null. Uses the memoized mailbox list; a
 * failure only hides the field and never fails the session.
 */
export async function jmapAuthservId(ctx: JmapContext): Promise<string | null> {
	const memo = ctx.memo === null ? null : (ctx.memo ??= {});
	if (memo?.authservId) return memo.authservId;
	const pending = loadJmapAuthservId(ctx);
	if (memo) {
		memo.authservId = pending;
		pending.catch(() => {
			if (memo.authservId === pending) memo.authservId = undefined;
		});
	}
	return pending;
}

async function loadJmapAuthservId(ctx: JmapContext): Promise<string | null> {
	try {
		const mailboxes = await listJmapMailboxes(ctx);
		if (!mailboxes.length) return null;
		const providers = await listMailboxReceivingProviders(ctx.db, mailboxes.map((mailbox) => mailbox.id));
		return providers.length > 0 && providers.every((provider) => provider === "cloudflare") ? TRUSTED_AUTHSERV_ID : null;
	} catch (error) {
		console.error("JMAP authservId check failed", error);
		return null;
	}
}

export async function listAccessibleMailboxIdSet(ctx: JmapContext): Promise<Set<string>> {
	return new Set((await listJmapMailboxes(ctx)).map((row) => row.id));
}

export type JmapFolder = { id: string; mailboxId: string; name: string; color: string; parentId: string | null; sortOrder: number };

/** Real folders of a set of Mailflare mailboxes, keyed by mailbox id. Labels are not mailboxes. */
export async function listFoldersByMailbox(ctx: JmapContext, mailboxIds: string[]): Promise<Map<string, JmapFolder[]>> {
	const result = new Map<string, JmapFolder[]>();
	if (mailboxIds.length === 0) return result;
	let rows: Array<{ id: string; mailboxId: string; name: string; color: string; parentId: string | null; sortOrder: number }>;
	try {
		rows = await ctx.db
			.select({
				id: folders.id,
				mailboxId: folders.mailboxId,
				name: folders.name,
				color: folders.color,
				parentId: folders.parentId,
				sortOrder: folders.sortOrder,
			})
			.from(folders)
			.where(inArray(folders.mailboxId, mailboxIds))
			.orderBy(asc(folders.sortOrder), asc(folders.name));
	} catch (error) {
		// Before the migration the folders table has no parent_id/sort_order: Mailbox/get still
		// answers with roots, roles and counts instead of failing the whole sync.
		if (!isMissingColumnError(error)) throw error;
		return result;
	}
	for (const row of rows) {
		const list = result.get(row.mailboxId) ?? [];
		list.push(row);
		result.set(row.mailboxId, list);
	}
	return result;
}

/** One real folder of one mailbox, or null. Used before treating a mailboxIds entry as a folder. */
export async function findFolder(ctx: JmapContext, mailboxId: string, folderId: string): Promise<JmapFolder | null> {
	const [row] = await ctx.db
		.select({
			id: folders.id,
			mailboxId: folders.mailboxId,
			name: folders.name,
			color: folders.color,
			parentId: folders.parentId,
			sortOrder: folders.sortOrder,
		})
		.from(folders)
		.where(and(eq(folders.id, folderId), eq(folders.mailboxId, mailboxId)))
		.limit(1);
	return row ?? null;
}

/** Addresses each mailbox may send from, for Identity objects. */
export async function listSendableAddresses(ctx: JmapContext, mailbox: AccessibleMailbox): Promise<string[]> {
	const [row] = await ctx.db.select().from(mailboxes).where(and(eq(mailboxes.id, mailbox.id))).limit(1);
	if (!row) return [];
	return getMailboxDomainAddresses(ctx.db, row);
}
