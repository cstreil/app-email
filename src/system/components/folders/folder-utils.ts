import { buildFolderTree, folderPathSegments, folderPathText, subtreeIds, unreadInSubtree, countsInSubtree, canDropFolder } from "@mailflare/plugin-sdk/host/lib/folders/tree";
import type { FolderCountsMap, FolderTreeNode } from "@mailflare/plugin-sdk/host/lib/folders/types";
import type { Translator } from "@mailflare/plugin-sdk/host/lib/i18n/utils";

export type FolderRow = {
	id: string;
	name: string;
	color?: string;
	parentId?: string | null;
	sortOrder?: number | null;
	mailboxId?: string;
};

export type FolderDisplayItem<T extends FolderRow> = T & {
	depth: number;
	children: FolderDisplayItem<T>[];
	path: string;
	parentPath: string;
};

function annotate<T extends FolderRow>(rows: T[], nodes: FolderTreeNode<T>[]): FolderDisplayItem<T>[] {
	return nodes.map((node) => {
		const segments = folderPathSegments(rows, node.id);
		const children = annotate(rows, node.children);
		return {
			...node,
			path: segments.join(" / "),
			parentPath: segments.slice(0, -1).join(" / "),
			children,
		};
	});
}

/** Tree with display paths and depths, used by the sidebar and the move dialogs. */
export function folderTreeWithPaths<T extends FolderRow>(rows: T[]): FolderDisplayItem<T>[] {
	return annotate(rows, buildFolderTree(rows));
}

/** Every folder in tree order, with the display path (`Finanzen / Steuer`) and parent path. */
export function flattenFolders<T extends FolderRow>(rows: T[]): Array<T & { depth: number; path: string; parentPath: string }> {
	const out: Array<T & { depth: number; path: string; parentPath: string }> = [];
	const visit = (node: FolderDisplayItem<T>) => {
		out.push({ ...node, depth: node.depth, path: node.path, parentPath: node.parentPath });
		for (const child of node.children) visit(child);
	};
	for (const root of folderTreeWithPaths(rows)) visit(root);
	return out;
}

/** Unread count shown by a tree row: the whole subtree while closed, the folder's own count while open. */
export function folderNavCount(rows: FolderRow[], folderId: string, counts: FolderCountsMap | undefined, open: boolean): number {
	if (!counts) return 0;
	if (open) {
		const entry = counts instanceof Map ? counts.get(folderId) : counts[folderId];
		return Number(entry?.unread ?? 0) || 0;
	}
	return unreadInSubtree(rows, folderId, counts);
}

/** How many emails and subfolders deleting this folder affects. */
export function folderDeleteImpact(rows: FolderRow[], folderId: string, counts: FolderCountsMap | undefined): { mails: number; subfolders: number } {
	const ids = subtreeIds(rows, folderId);
	const mails = counts ? countsInSubtree(rows, folderId, counts).total : 0;
	return { mails, subfolders: Math.max(0, ids.length - 1) };
}

export type FolderDropPosition = "before" | "inside" | "after";

/** Where a dragged row would land inside the hovered row: top edge before, middle inside, bottom edge after. */
export function dropPosition(clientY: number, rect: { top: number; height: number }): FolderDropPosition {
	if (!rect.height) return "inside";
	const ratio = (clientY - rect.top) / rect.height;
	if (ratio < 0.28) return "before";
	if (ratio > 0.72) return "after";
	return "inside";
}

export type FolderDrag = { kind: "folder"; folderId: string; mailboxId?: string };
export type MessageDrag = { kind: "messages"; messageIds: string[] };
export type LabelDrag = { kind: "label"; labelId: string; mailboxId?: string };
export type MailDropDrag = FolderDrag | MessageDrag | LabelDrag;

export function folderDropAllowed(rows: FolderRow[], drag: MailDropDrag | null, targetId: string): boolean {
	if (!drag) return false;
	if (drag.kind === "messages") return rows.some((row) => row.id === targetId);
	if (drag.kind !== "folder") return false;
	return canDropFolder(rows, drag.folderId, targetId);
}

/** The hint text shown under a hovered drop target. */
export function dropHintText(
	drag: MailDropDrag | null,
	target: { kind: "folder" | "label" | "system"; name: string },
	t: Translator,
	position: FolderDropPosition = "inside",
): string | null {
	if (!drag) return null;
	if (drag.kind === "messages") {
		if (target.kind === "label") return t("labels.dropLabel", { name: target.name });
		return t("folders.dropMove", { name: target.name });
	}
	if (drag.kind === "label") return null;
	if (target.kind !== "folder") return null;
	if (position !== "inside") return t("folders.dropMoveHere");
	return t("folders.dropMove", { name: target.name });
}

/**
 * The order updates for dragging `movingId` between siblings of `parentId`, before or after `targetId`.
 * Siblings are renumbered 0..n-1 only where their value changes.
 */
export function reorderFolderOrder<T extends FolderRow>(
	rows: T[],
	movingId: string,
	parentId: string | null,
	targetId: string | null,
	position: "before" | "after",
): Array<{ id: string; sortOrder: number }> {
	const siblings = rows
		.filter((row) => (row.parentId ?? null) === parentId && row.id !== movingId)
		.sort((a, b) => ((a.sortOrder ?? 0) - (b.sortOrder ?? 0)) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
	const existing = rows.find((row) => row.id === movingId);
	if (!existing) return [];
	let index = targetId ? siblings.findIndex((row) => row.id === targetId) : -1;
	if (index === -1) index = position === "before" ? 0 : siblings.length;
	else if (position === "after") index += 1;
	const ordered = [...siblings.slice(0, index), existing, ...siblings.slice(index)];
	const updates: Array<{ id: string; sortOrder: number }> = [];
	ordered.forEach((row, sortOrder) => {
		const originalOrder = row.sortOrder ?? 0;
		if (row.id === movingId) {
			if (originalOrder !== sortOrder || (row.parentId ?? null) !== parentId) updates.push({ id: row.id, sortOrder });
		} else if (originalOrder !== sortOrder) {
			updates.push({ id: row.id, sortOrder });
		}
	});
	return updates;
}

/** Folders and the top level that a folder can move into (no self, no descendants), filtered by a search string. */
export function folderMoveTargets<T extends FolderRow>(rows: T[], movingId: string, query = ""): Array<{ id: string | null; name: string; path: string }> {
	const allowed = new Set<string | null>([null]);
	for (const row of rows) if (canDropFolder(rows, movingId, row.id)) allowed.add(row.id);
	const items: Array<{ id: string | null; name: string; path: string }> = [];
	const needle = query.trim().toLowerCase();
	for (const item of flattenFolders(rows)) {
		if (!allowed.has(item.id)) continue;
		if (needle && !item.path.toLowerCase().includes(needle)) continue;
		items.push({ id: item.id, name: item.name, path: item.path });
	}
	const showTop = !needle || "top level".includes(needle);
	return showTop ? [{ id: null, name: "", path: "" }, ...items] : items;
}

/** Folders in tree order matching a search over their full path. */
export function searchFolders<T extends FolderRow>(rows: T[], query: string): Array<T & { depth: number; path: string; parentPath: string }> {
	const items = flattenFolders(rows);
	const needle = query.trim().toLowerCase();
	if (!needle) return items;
	return items.filter((item) => item.path.toLowerCase().includes(needle));
}

export { folderPathText };
