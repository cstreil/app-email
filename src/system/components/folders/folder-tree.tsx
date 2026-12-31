"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import clsx from "clsx";
import {
	ArrowDown,
	ArrowUp,
	Check,
	ChevronRight,
	Edit02,
	Folder,
	FolderPlus,
	MoreVerticalOutline,
	Palette,
	Plus,
	Trash2,
	X,
} from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { useSelectedMailbox } from "@mailflare/plugin-sdk/host/components/mailbox-provider";
import { NavSectionHeader, useSectionOpen } from "@mailflare/plugin-sdk/host/components/nav-section-header";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
	IconButton,
	Input,
} from "@mailflare/plugin-sdk/host/design-system";
import type { MessageCounts } from "@mailflare/plugin-sdk/host/hooks/types";
import { folderColorKeys } from "@mailflare/plugin-sdk/host/lib/folders/color-keys";
import { FOLDER_COLOR_OPTIONS } from "@mailflare/plugin-sdk/host/lib/folders/colors";
import { compareFolders, canDropFolder } from "@mailflare/plugin-sdk/host/lib/folders/tree";
import { canManageMailbox } from "@mailflare/plugin-sdk/host/lib/mailboxes/permissions";
import { readStorage, writeStorage } from "@mailflare/plugin-sdk/host/components/reorderable-list-utils";
import { createFolder, updateFolder, type MailFolder } from "../../lib/folders/client";
import { DeleteFolderDialog } from "./delete-folder-dialog";
import { MoveFolderDialog } from "./move-folder-dialog";
import {
	dropHintText,
	dropPosition,
	folderNavCount,
	folderTreeWithPaths,
	reorderFolderOrder,
	type FolderDropPosition,
	type FolderDisplayItem,
} from "./folder-utils";
import {
	dragPayloadFrom,
	endMailDrag,
	setFolderDragData,
	startMailDrag,
	useMailDrag,
	type MailDragState,
} from "../messages/mail-drag";
import { folderErrorText, moveMessagesToFolder } from "../messages/organize-actions";

const subscribeNothing = () => () => {};
const hydratedOnClient = () => true;
const hydratedOnServer = () => false;

function openStorageKey(userId: string | null | undefined): string {
	return `mailflare:nav:open-folders:${userId ?? "anonymous"}`;
}

type VisibleFolder = FolderDisplayItem<MailFolder>;

type DropTarget = { id: string; position: FolderDropPosition };

/**
 * The folder tree of the sidebar: nested folders with counts, inline create and rename,
 * a menu on the button and on right click, drag to move or nest, and a tree keyboard model.
 */
export function FolderTree({
	mailboxId,
	folders,
	counts,
	userId,
}: {
	mailboxId: string | undefined;
	folders: MailFolder[];
	counts: MessageCounts;
	userId: string | null | undefined;
}) {
	const { t } = useLanguage();
	const { selectedMailbox } = useSelectedMailbox();
	const canManage = canManageMailbox(selectedMailbox?.permission);
	const router = useRouter();
	const pathname = usePathname();
	const drag = useMailDrag();
	const hydrated = useSyncExternalStore(subscribeNothing, hydratedOnClient, hydratedOnServer);
	const storageKey = openStorageKey(userId);
	const [storedKey, setStoredKey] = useState(storageKey);
	const [openState, setOpenState] = useState<string[] | null>(null);
	if (storedKey !== storageKey) {
		setStoredKey(storageKey);
		setOpenState(null);
	}
	const storedOpen = openState ?? (hydrated ? readStorage<string[]>(storageKey, []) : []);
	const openSet = useMemo(() => new Set(storedOpen), [storedOpen]);
	const [sectionOpen, toggleSection] = useSectionOpen("mailflare:nav:folders-section-open");
	const [focusedId, setFocusedId] = useState<string | null>(null);
	const [editingId, setEditingId] = useState<string | null>(null);
	const [editingName, setEditingName] = useState("");
	const [creating, setCreating] = useState<{ parentId: string | null; name: string } | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [deleteTarget, setDeleteTarget] = useState<MailFolder | null>(null);
	const [moveTarget, setMoveTarget] = useState<MailFolder | null>(null);
	const [contextMenu, setContextMenu] = useState<{ folderId: string; x: number; y: number } | null>(null);
	const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
	const [busy, setBusy] = useState(false);
	const rowRefs = useRef(new Map<string, HTMLDivElement>());
	const createInputRef = useRef<HTMLInputElement>(null);
	const editInputRef = useRef<HTMLInputElement>(null);
	const dialogReturnFolderId = useRef<string | null>(null);
	const hoverTimer = useRef<number | null>(null);
	const hoverFolderId = useRef<string | null>(null);

	const tree = useMemo(() => folderTreeWithPaths(folders), [folders]);
	const visibleRows = useMemo<VisibleFolder[]>(() => {
		const rows: VisibleFolder[] = [];
		const walk = (nodes: VisibleFolder[]) => {
			for (const node of nodes) {
				rows.push(node);
				if (openSet.has(node.id) && node.children.length > 0) walk(node.children);
			}
		};
		walk(tree);
		return rows;
	}, [openSet, tree]);

	const activeFolderId = useMemo(() => {
		const match = pathname.match(/^\/folders\/([^/]+)/);
		return match ? decodeURIComponent(match[1]) : null;
	}, [pathname]);

	const activeAncestors = useMemo(() => {
		if (!activeFolderId) return [] as string[];
		const byId = new Map(folders.map((folder) => [folder.id, folder]));
		const ids: string[] = [];
		let current = byId.get(activeFolderId);
		const seen = new Set<string>();
		while (current?.parentId && !seen.has(current.parentId)) {
			seen.add(current.parentId);
			ids.push(current.parentId);
			current = byId.get(current.parentId);
		}
		if (folders.some((folder) => folder.parentId === activeFolderId)) ids.push(activeFolderId);
		return ids;
	}, [activeFolderId, folders]);
	const openedActiveId = useRef<string | null>(null);

	useEffect(() => {
		if (!hydrated || !activeFolderId || openedActiveId.current === activeFolderId) return;
		openedActiveId.current = activeFolderId;
		const missing = activeAncestors.filter((id) => !openSet.has(id));
		if (missing.length === 0) return;
		const next = [...openSet, ...missing];
		// Opening the active folder and its ancestors is navigation, not a user toggle.
		// eslint-disable-next-line react-hooks/set-state-in-effect
		setOpenState(next);
		writeStorage(storageKey, next);
	}, [activeAncestors, activeFolderId, hydrated, openSet, storageKey]);

	useEffect(() => {
		if (activeFolderId === null) openedActiveId.current = null;
	}, [activeFolderId]);

	const effectiveOpenSet = openSet;
	const renderedRows = visibleRows;

	const tabbableId = renderedRows.some((row) => row.id === focusedId)
		? focusedId
		: (renderedRows.find((row) => row.id === activeFolderId)?.id ?? renderedRows[0]?.id ?? null);

	function persistOpen(ids: string[]) {
		setOpenState(ids);
		writeStorage(storageKey, ids);
	}

	function setFolderOpen(id: string, open: boolean) {
		const next = new Set(openSet);
		if (open) next.add(id);
		else next.delete(id);
		persistOpen([...next]);
	}

	function toggleFolderOpen(id: string) {
		setFolderOpen(id, !effectiveOpenSet.has(id));
	}

	function focusRow(id: string) {
		setFocusedId(id);
		requestAnimationFrame(() => rowRefs.current.get(id)?.focus());
	}

	function restoreDialogRowFocus() {
		const id = dialogReturnFolderId.current;
		dialogReturnFolderId.current = null;
		if (!id) return;
		requestAnimationFrame(() => rowRefs.current.get(id)?.focus());
	}

	function focusWithKeyboard(event: ReactKeyboardEvent<HTMLDivElement>, row: VisibleFolder) {
		if (event.target !== event.currentTarget) return;
		if (editingId || creating) return;
		const index = renderedRows.findIndex((item) => item.id === row.id);
		const rtl = typeof document !== "undefined" && document.documentElement.dir === "rtl";
		const expandKey = rtl ? "ArrowLeft" : "ArrowRight";
		const collapseKey = rtl ? "ArrowRight" : "ArrowLeft";
		if (event.key === "ArrowDown") {
			event.preventDefault();
			const next = renderedRows[Math.min(renderedRows.length - 1, index + 1)];
			if (next) focusRow(next.id);
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			const next = renderedRows[Math.max(0, index - 1)];
			if (next) focusRow(next.id);
		} else if (event.key === "Home") {
			event.preventDefault();
			if (renderedRows[0]) focusRow(renderedRows[0].id);
		} else if (event.key === "End") {
			event.preventDefault();
			const last = renderedRows.at(-1);
			if (last) focusRow(last.id);
		} else if (event.key === expandKey) {
			event.preventDefault();
			if (row.children.length === 0) return;
			if (!effectiveOpenSet.has(row.id)) setFolderOpen(row.id, true);
			else if (row.children[0]) focusRow(row.children[0].id);
		} else if (event.key === collapseKey) {
			event.preventDefault();
			if (row.children.length > 0 && effectiveOpenSet.has(row.id)) setFolderOpen(row.id, false);
			else if (row.parentId) focusRow(row.parentId);
		} else if (event.key === "Enter") {
			event.preventDefault();
			router.push(`/folders/${encodeURIComponent(row.id)}`);
		} else if (event.key === " ") {
			event.preventDefault();
			if (row.children.length > 0) toggleFolderOpen(row.id);
			else router.push(`/folders/${encodeURIComponent(row.id)}`);
		} else if (event.key === "F2") {
			event.preventDefault();
			startRename(row);
		}
	}

	function startRename(folder: MailFolder) {
		if (!canManage) return;
		setError(null);
		setEditingId(folder.id);
		setEditingName(folder.name);
		requestAnimationFrame(() => {
			editInputRef.current?.focus();
			editInputRef.current?.select();
		});
	}

	async function saveRename(folder: MailFolder) {
		if (!canManage) return;
		const name = editingName.trim();
		if (!name || name === folder.name) {
			setEditingId(null);
			return;
		}
		setBusy(true);
		setError(null);
		try {
			await updateFolder(folder.id, { name });
			setEditingId(null);
		} catch (caught) {
			setError(folderErrorText(t, caught, "navigation.updateFolderFailed"));
		} finally {
			setBusy(false);
		}
	}

	function startCreate(parentId: string | null) {
		if (!canManage) return;
		setError(null);
		setCreating({ parentId, name: "" });
		if (parentId) setFolderOpen(parentId, true);
		requestAnimationFrame(() => createInputRef.current?.focus());
	}

	async function saveCreate() {
		if (!canManage || !creating || !mailboxId) return;
		const name = creating.name.trim();
		if (!name) {
			setCreating(null);
			return;
		}
		setBusy(true);
		setError(null);
		try {
			await createFolder(mailboxId, { name, parentId: creating.parentId });
			setCreating(null);
		} catch (caught) {
			setError(folderErrorText(t, caught, "navigation.createFolderFailed"));
		} finally {
			setBusy(false);
		}
	}

	async function changeColor(folder: MailFolder, color: string) {
		if (!canManage || folder.color === color || busy) return;
		setBusy(true);
		setError(null);
		try {
			await updateFolder(folder.id, { color });
		} catch (caught) {
			setError(folderErrorText(t, caught, "navigation.updateFolderFailed"));
		} finally {
			setBusy(false);
		}
	}

	function siblingsOf(folder: MailFolder): MailFolder[] {
		return folders.filter((row) => (row.parentId ?? null) === (folder.parentId ?? null)).sort(compareFolders);
	}

	async function applyOrderUpdates(updates: Array<{ id: string; sortOrder: number }>) {
		for (const entry of updates) await updateFolder(entry.id, { sortOrder: entry.sortOrder });
	}

	async function moveFolderOrder(folder: MailFolder, direction: -1 | 1) {
		if (!canManage) return;
		const siblings = siblingsOf(folder);
		const index = siblings.findIndex((row) => row.id === folder.id);
		const neighbour = siblings[index + direction];
		if (!neighbour || busy) return;
		setBusy(true);
		setError(null);
		try {
			const updates = reorderFolderOrder(folders, folder.id, folder.parentId ?? null, neighbour.id, direction === 1 ? "after" : "before");
			await applyOrderUpdates(updates);
		} catch (caught) {
			setError(folderErrorText(t, caught, "actions.error.update"));
		} finally {
			setBusy(false);
		}
	}

	async function moveFolderToParent(folder: MailFolder, parentId: string | null) {
		if (!canManage || (folder.parentId ?? null) === parentId) return;
		const siblings = folders.filter((row) => (row.parentId ?? null) === parentId);
		const sortOrder = siblings.reduce((max, row) => Math.max(max, row.sortOrder ?? 0), -1) + 1;
		await updateFolder(folder.id, { parentId, sortOrder });
		if (parentId) setFolderOpen(parentId, true);
	}

	useEffect(() => () => {
		if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
	}, []);

	function clearHoverTimer() {
		if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
		hoverTimer.current = null;
		hoverFolderId.current = null;
	}

	function scheduleHoverOpen(folder: VisibleFolder) {
		if (effectiveOpenSet.has(folder.id) || folder.children.length === 0) {
			clearHoverTimer();
			return;
		}
		if (hoverFolderId.current === folder.id) return;
		clearHoverTimer();
		hoverFolderId.current = folder.id;
		hoverTimer.current = window.setTimeout(() => {
			hoverTimer.current = null;
			hoverFolderId.current = null;
			setFolderOpen(folder.id, true);
		}, 550);
	}

	function dropIsAllowed(row: VisibleFolder, active: NonNullable<MailDragState>): boolean {
		if (!active || !canManage) return false;
		if (active.kind === "messages") return true;
		if (active.kind !== "folder") return false;
		if (active.mailboxId && mailboxId && active.mailboxId !== mailboxId) return false;
		return active.folderId !== row.id && canDropFolder(folders, active.folderId, row.id);
	}

	function onRowDragOver(event: ReactDragEvent<HTMLDivElement>, folder: VisibleFolder) {
		if (!canManage) return;
		const active = drag ?? dragPayloadFrom(event.dataTransfer);
		if (!active) return;
		if (active.kind === "messages") {
			event.preventDefault();
			event.stopPropagation();
			event.dataTransfer.dropEffect = "move";
			setDropTarget({ id: folder.id, position: "inside" });
			scheduleHoverOpen(folder);
			return;
		}
		if (active.kind !== "folder") return;
		if (active.mailboxId && mailboxId && active.mailboxId !== mailboxId) return;
		if (active.folderId === folder.id) return;
		const position = dropPosition(event.clientY, event.currentTarget.getBoundingClientRect());
		const parentId = position === "inside" ? folder.id : (folder.parentId ?? null);
		if (!canDropFolder(folders, active.folderId, parentId)) return;
		event.preventDefault();
		event.stopPropagation();
		event.dataTransfer.dropEffect = "move";
		setDropTarget({ id: folder.id, position });
		if (position === "inside") scheduleHoverOpen(folder);
		else clearHoverTimer();
	}

	async function onRowDrop(event: ReactDragEvent<HTMLDivElement>, folder: VisibleFolder) {
		if (!canManage) return;
		const active = drag ?? dragPayloadFrom(event.dataTransfer);
		const position = dropTarget?.id === folder.id ? dropTarget.position : "inside";
		clearHoverTimer();
		setDropTarget(null);
		endMailDrag();
		if (!active) return;
		event.preventDefault();
		event.stopPropagation();
		setError(null);
		if (active.kind === "messages") {
			try {
				await moveMessagesToFolder(active.messageIds, folder.id);
			} catch (caught) {
				setError(folderErrorText(t, caught, "actions.error.update"));
			}
			return;
		}
		if (active.kind !== "folder") return;
		if (active.mailboxId && mailboxId && active.mailboxId !== mailboxId) return;
		if (active.folderId === folder.id) return;
		setBusy(true);
		try {
			if (position === "inside") {
				const siblings = folders.filter((row) => (row.parentId ?? null) === folder.id);
				const sortOrder = siblings.reduce((max, row) => Math.max(max, row.sortOrder ?? 0), -1) + 1;
				await updateFolder(active.folderId, { parentId: folder.id, sortOrder });
				setFolderOpen(folder.id, true);
			} else {
				const parentId = folder.parentId ?? null;
				const updates = reorderFolderOrder(folders, active.folderId, parentId, folder.id, position);
				const moved = updates.find((entry) => entry.id === active.folderId);
				if (moved) {
					await updateFolder(active.folderId, { parentId, sortOrder: moved.sortOrder });
					for (const entry of updates) if (entry.id !== active.folderId) await updateFolder(entry.id, { sortOrder: entry.sortOrder });
				} else {
					await applyOrderUpdates(updates);
				}
			}
		} catch (caught) {
			setError(folderErrorText(t, caught, "actions.error.update"));
		} finally {
			setBusy(false);
		}
	}

	function menuItems(folder: MailFolder) {
		const siblings = siblingsOf(folder);
		const index = siblings.findIndex((row) => row.id === folder.id);
		return (
			<>
				<DropdownMenuItem icon={<FolderPlus size={16} />} onSelect={() => startCreate(folder.id)}>{t("folders.newSubfolder")}</DropdownMenuItem>
				<DropdownMenuItem icon={<Edit02 size={16} />} onSelect={() => startRename(folder)}>{t("navigation.editFolder")}</DropdownMenuItem>
				<DropdownMenuSub>
					<DropdownMenuSubTrigger icon={<Palette size={16} />}>{t("navigation.color")}</DropdownMenuSubTrigger>
					<DropdownMenuSubContent className="grid min-w-0 grid-cols-4 gap-1 p-3">
						{FOLDER_COLOR_OPTIONS.map((option) => (
							<DropdownMenuItem
								key={option.value}
								inset={false}
								aria-label={t(folderColorKeys[option.value])}
								aria-current={folder.color === option.value || undefined}
								title={t(folderColorKeys[option.value])}
								className="flex h-7 w-7 items-center justify-center rounded-full p-0"
								onSelect={() => void changeColor(folder, option.value)}
							>
								<span aria-hidden="true" className={clsx("h-5 w-5 rounded-full", folder.color === option.value && "ring-2 ring-line-strong ring-offset-2")} style={{ backgroundColor: option.value }} />
							</DropdownMenuItem>
						))}
					</DropdownMenuSubContent>
				</DropdownMenuSub>
				<DropdownMenuItem icon={<FolderPlus size={16} />} onSelect={() => { dialogReturnFolderId.current = folder.id; setMoveTarget(folder); }}>{t("common.moveTo")}…</DropdownMenuItem>
				<DropdownMenuItem icon={<ArrowUp size={16} />} disabled={index <= 0} onSelect={() => void moveFolderOrder(folder, -1)}>{t("folders.moveUp")}</DropdownMenuItem>
				<DropdownMenuItem icon={<ArrowDown size={16} />} disabled={index < 0 || index >= siblings.length - 1} onSelect={() => void moveFolderOrder(folder, 1)}>{t("folders.moveDown")}</DropdownMenuItem>
				<DropdownMenuSeparator />
				<DropdownMenuItem destructive icon={<Trash2 size={16} />} onSelect={() => { dialogReturnFolderId.current = folder.id; setDeleteTarget(folder); }}>{t("common.delete")}</DropdownMenuItem>
			</>
		);
	}

	function renderCreateRow(parentId: string | null, depth: number) {
		if (!canManage || !creating || creating.parentId !== parentId) return null;
		const inputId = `new-folder-${parentId ?? "root"}`;
		return (
			<form
				key={inputId}
				className="flex min-h-9 items-center gap-3 rounded-control px-2.5 max-md:min-h-11"
				style={{ paddingInlineStart: `${10 + Math.max(0, depth - 1) * 18}px` }}
				onSubmit={(event) => {
					event.preventDefault();
					void saveCreate();
				}}
				onClick={(event) => event.stopPropagation()}
			>
				<span className="grid size-[18px] shrink-0 place-items-center" aria-hidden="true">
					<Folder size={18} strokeWidth={1.9} className="shrink-0 text-fg-muted" />
				</span>
				<Input
					ref={createInputRef}
					id={inputId}
					aria-label={t("navigation.folderName")}
					placeholder={t("navigation.folderName")}
					value={creating.name}
					disabled={busy}
					onChange={(event) => setCreating({ parentId, name: event.target.value })}
					onKeyDown={(event) => {
						event.stopPropagation();
						if (event.key === "Escape") {
							event.preventDefault();
							setCreating(null);
						}
					}}
					className="h-7 min-w-0 flex-1 px-1.5 text-[13px]"
				/>
				<button type="submit" disabled={busy || !creating.name.trim()} aria-label={t("common.save")} title={t("common.save")} className="grid size-6 shrink-0 place-items-center rounded-control text-fg-secondary hover:bg-surface-muted hover:text-fg disabled:opacity-40">
					<Check size={14} aria-hidden="true" />
				</button>
				<button type="button" onClick={() => setCreating(null)} aria-label={t("common.cancel")} title={t("common.cancel")} className="grid size-6 shrink-0 place-items-center rounded-control text-fg-secondary hover:bg-surface-muted hover:text-fg">
					<X size={14} aria-hidden="true" />
				</button>
			</form>
		);
	}

	function renderRow(folder: VisibleFolder) {
		const isOpen = effectiveOpenSet.has(folder.id);
		const active = activeFolderId === folder.id;
		const count = folderNavCount(folders, folder.id, counts.customFolders, isOpen);
		const activeDrag = drag ?? null;
		const isMessageDrag = activeDrag?.kind === "messages";
		const allowed = activeDrag ? (isMessageDrag ? canManage : dropIsAllowed(folder, activeDrag)) : false;
		const draggingFolder = activeDrag?.kind === "folder" && activeDrag.folderId === folder.id;
		const hovered = dropTarget?.id === folder.id;
		const hint = hovered && activeDrag ? dropHintText(activeDrag, { kind: "folder", name: folder.name }, t, dropTarget?.position ?? "inside") : null;
		const editing = editingId === folder.id;
		const href = `/folders/${encodeURIComponent(folder.id)}`;
		const rowClass = clsx(
			"group/row relative flex min-h-9 min-w-0 items-center gap-3 rounded-control px-2.5 text-start text-sm tracking-[-0.003em] text-fg outline-none transition-colors focus-visible:ring-2 focus-visible:ring-focus max-md:min-h-11",
			active ? "bg-accent-selected font-medium" : "hover:bg-surface-muted",
			activeDrag && !allowed && "opacity-40",
			activeDrag && allowed && !hovered && "bg-accent-tint",
			hovered && "bg-accent-tint ring-1 ring-focus",
			draggingFolder && "opacity-50",
		);
		return (
			<div key={folder.id} className="relative">
				<div
					ref={(node) => {
						if (node) rowRefs.current.set(folder.id, node);
						else rowRefs.current.delete(folder.id);
					}}
					role="treeitem"
					aria-label={folder.name}
					aria-level={folder.depth}
					aria-expanded={folder.children.length > 0 ? isOpen : undefined}
					aria-selected={active}
					aria-current={active ? "page" : undefined}
					data-folder-id={folder.id}
					tabIndex={tabbableId === folder.id ? 0 : -1}
					draggable={canManage && !editing && !busy}
					onFocus={() => setFocusedId(folder.id)}
					onKeyDown={(event) => focusWithKeyboard(event, folder)}
					onClick={(event) => {
						if (editing) return;
						if ((event.target as HTMLElement).closest("a,button,input,form")) return;
						router.push(href);
					}}
					onContextMenu={(event) => {
						if (editing || !canManage) return;
						event.preventDefault();
						setFocusedId(folder.id);
						setContextMenu({ folderId: folder.id, x: event.clientX, y: event.clientY });
					}}
					onDragStart={(event) => {
						if (!canManage || editing) return;
						event.stopPropagation();
						startMailDrag({ kind: "folder", folderId: folder.id, mailboxId });
						setFolderDragData(event.dataTransfer, folder.id);
					}}
					onDragEnd={() => {
						clearHoverTimer();
						setDropTarget(null);
						endMailDrag();
					}}
					onDragEnter={(event) => onRowDragOver(event, folder)}
					onDragOver={(event) => onRowDragOver(event, folder)}
					onDragLeave={(event) => {
						if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
						clearHoverTimer();
						if (dropTarget?.id === folder.id) setDropTarget(null);
					}}
					onDrop={(event) => void onRowDrop(event, folder)}
					className={rowClass}
					style={{ paddingInlineStart: `${10 + Math.max(0, folder.depth - 1) * 18}px` }}
				>
					{activeDrag && allowed && !isMessageDrag && (
						<>
							<span aria-hidden="true" className={clsx("pointer-events-none absolute inset-x-2 top-0 h-0.5 rounded-full bg-accent", hovered && dropTarget?.position === "before" ? "opacity-100" : "opacity-0")} />
							<span aria-hidden="true" className={clsx("pointer-events-none absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-accent", hovered && dropTarget?.position === "after" ? "opacity-100" : "opacity-0")} />
						</>
					)}
					<span className="relative grid size-[18px] shrink-0 place-items-center">
						{folder.children.length > 0 && (
							<button
								type="button"
								tabIndex={-1}
								aria-label={isOpen ? t("folders.collapse", { name: folder.name }) : t("folders.expand", { name: folder.name })}
								onClick={(event) => {
									event.stopPropagation();
									toggleFolderOpen(folder.id);
								}}
								className="absolute -start-4 top-1/2 grid h-6 w-4 -translate-y-1/2 place-items-center rounded-[4px] text-fg-secondary hover:text-fg max-md:-start-5 max-md:h-11 max-md:w-5"
							>
								<ChevronRight size={12} aria-hidden="true" className={clsx("transition-transform rtl:-scale-x-100", isOpen && "rotate-90")} />
							</button>
						)}
						<Folder
							size={18}
							strokeWidth={1.9}
							weight={isOpen || active ? "fill" : undefined}
							className={clsx("shrink-0", active ? "text-fg" : "text-fg-muted")}
							style={folder.color ? { color: folder.color } : undefined}
							aria-hidden="true"
						/>
					</span>
					{editing ? (
						<form
							className="flex min-w-0 flex-1 items-center gap-1"
							onClick={(event) => event.stopPropagation()}
							onSubmit={(event) => {
								event.preventDefault();
								void saveRename(folder);
							}}
						>
							<Input
								ref={editInputRef}
								aria-label={t("navigation.folderName")}
								value={editingName}
								disabled={busy}
								onChange={(event) => setEditingName(event.target.value)}
								onBlur={() => { if (!busy) setEditingId(null); }}
								onKeyDown={(event) => {
									event.stopPropagation();
									if (event.key === "Escape") {
										event.preventDefault();
										setEditingId(null);
									}
								}}
								className="h-7 min-w-0 flex-1 px-1.5 text-[13px]"
							/>
						</form>
					) : (
						<Link
							href={href}
							tabIndex={-1}
							draggable={canManage && !editing && !busy}
							onDoubleClick={(event) => event.preventDefault()}
							title={folder.path}
							className="min-w-0 flex-1 truncate text-sm leading-5 outline-none"
						>
							{folder.name}
						</Link>
					)}
					{!editing && count > 0 && (
						<span className={clsx("ms-auto shrink-0 text-xs font-medium tabular-nums text-fg-secondary", active && "text-fg", "group-hover/row:opacity-0 group-focus-within/row:opacity-0", canManage && "max-md:me-11")}>
							{count > 99 ? "99+" : count}
						</span>
					)}
					{!editing && canManage && (
						<span className="absolute end-1.5 top-1/2 -translate-y-1/2 max-md:end-0" onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
							<DropdownMenu modal={false}>
								<DropdownMenuTrigger asChild>
									<IconButton
										aria-label={`${t("navigation.folderOptions")}: ${folder.name}`}
										title={t("navigation.folderOptions")}
										className="pointer-events-none grid size-6 place-items-center rounded-control p-0 text-fg-secondary opacity-0 hover:bg-surface hover:text-fg focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100 data-[state=open]:pointer-events-auto data-[state=open]:opacity-100 max-md:pointer-events-auto max-md:size-11 max-md:opacity-100"
									>
										<MoreVerticalOutline size={14} weight="fill" aria-hidden="true" />
									</IconButton>
								</DropdownMenuTrigger>
								<DropdownMenuContent side="right" align="start" className="w-48">{menuItems(folder)}</DropdownMenuContent>
							</DropdownMenu>
						</span>
					)}
					{hint && (
						<span role="status" className="pointer-events-none absolute start-5 top-[calc(100%+2px)] z-50 max-w-[180px] truncate rounded-lg bg-fg px-2.5 py-1.5 text-xs font-medium text-canvas shadow-flyout">
							{hint}
						</span>
					)}
				</div>
				{activeDrag && allowed && hovered && dropTarget?.position !== "inside" && (
					<span aria-hidden="true" className={clsx("pointer-events-none absolute inset-x-2 z-10 h-0.5 rounded-full bg-accent", dropTarget?.position === "before" ? "top-[-1px]" : "bottom-[-1px]")} />
				)}
			</div>
		);
	}

	const contextFolder = contextMenu ? folders.find((folder) => folder.id === contextMenu.folderId) ?? null : null;

	return (
		<>
			<NavSectionHeader label={t("navigation.folders")} open={sectionOpen} onToggle={toggleSection}>
				{canManage && (
					<button
						type="button"
						onClick={() => { if (!sectionOpen) toggleSection(); startCreate(null); }}
						disabled={!mailboxId || busy}
						aria-label={t("navigation.createFolder")}
						title={t("navigation.createFolder")}
						className="grid size-7 place-items-center rounded-control text-fg-secondary transition-colors hover:bg-surface-muted hover:text-fg disabled:opacity-40 max-md:size-11"
					>
						<Plus className="h-4 w-4" aria-hidden="true" />
					</button>
				)}
			</NavSectionHeader>
			{sectionOpen && renderedRows.length === 0 && !creating && (
				<div className="px-2.5 py-1.5 text-xs text-fg-secondary">{t("navigation.noFolders")}</div>
			)}
			{sectionOpen && (
				<div
					role="tree"
					aria-label={t("navigation.folders")}
					className="flex flex-col gap-px"
				>
					{renderCreateRow(null, 1)}
					{renderedRows.map((folder) => (
						<div key={folder.id} className="contents">
							{renderRow(folder)}
							{renderCreateRow(folder.id, folder.depth + 1)}
						</div>
					))}
				</div>
			)}
			{sectionOpen && error && (
				<p role="alert" className="px-2.5 py-1.5 text-xs text-danger">{error}</p>
			)}
			{contextMenu && contextFolder && (
				<DropdownMenu modal={false} open onOpenChange={(next) => { if (!next) setContextMenu(null); }}>
					<DropdownMenuTrigger asChild>
						<span aria-hidden="true" style={{ position: "fixed", left: contextMenu.x, top: contextMenu.y, width: 1, height: 1 }} />
					</DropdownMenuTrigger>
					<DropdownMenuContent side="bottom" align="start" className="w-48">{menuItems(contextFolder)}</DropdownMenuContent>
				</DropdownMenu>
			)}
			<DeleteFolderDialog
				open={deleteTarget !== null}
				onOpenChange={(next) => { if (!next) { setDeleteTarget(null); restoreDialogRowFocus(); } }}
				folder={deleteTarget}
				folders={folders}
				counts={counts.customFolders}
				onDeleted={(result) => {
					if (deleteTarget && result.deleted.includes(deleteTarget.id) && activeFolderId && result.deleted.includes(activeFolderId)) {
						router.push(deleteTarget.parentId ? `/folders/${encodeURIComponent(deleteTarget.parentId)}` : "/inbox");
					}
					setDeleteTarget(null);
					restoreDialogRowFocus();
				}}
			/>
			<MoveFolderDialog
				open={moveTarget !== null}
				onOpenChange={(next) => { if (!next) { setMoveTarget(null); restoreDialogRowFocus(); } }}
				folder={moveTarget}
				folders={folders}
				onMove={async (parentId) => {
					if (!moveTarget) return;
					await moveFolderToParent(moveTarget, parentId);
					setMoveTarget(null);
					restoreDialogRowFocus();
				}}
			/>
		</>
	);
}
