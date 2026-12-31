"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import clsx from "clsx";
import { ArrowDown, ArrowUp, Check, Edit02, MoreVerticalOutline, Palette, Plus, Trash2, X } from "@mailflare/plugin-sdk/host/components/icons";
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
	confirmDestructive,
} from "@mailflare/plugin-sdk/host/design-system";
import type { MessageCounts } from "@mailflare/plugin-sdk/host/hooks/types";
import { folderColorKeys } from "@mailflare/plugin-sdk/host/lib/folders/color-keys";
import { FOLDER_COLOR_OPTIONS } from "@mailflare/plugin-sdk/host/lib/folders/colors";
import { canLabelMailbox, canManageMailbox } from "@mailflare/plugin-sdk/host/lib/mailboxes/permissions";
import { createLabel, deleteLabel, setMessageLabels, updateLabel, type MailLabel } from "../../lib/labels/client";
import { dragPayloadFrom, endMailDrag, setLabelDragData, startMailDrag, useMailDrag } from "../messages/mail-drag";
import { labelErrorText } from "../messages/organize-actions";
import { moveLabelOrder, orderedLabels, reorderLabelOrder } from "./label-utils";

/** The labels section below the folder tree: coloured dots, counts, inline create/rename, menu and drop to label. */
export function LabelsList({
	mailboxId,
	labels,
	counts,
}: {
	mailboxId: string | undefined;
	labels: MailLabel[];
	counts: MessageCounts;
}) {
	const { t } = useLanguage();
	const { selectedMailbox } = useSelectedMailbox();
	const canManage = canManageMailbox(selectedMailbox?.permission);
	const canLabel = canLabelMailbox(selectedMailbox?.permission);
	const router = useRouter();
	const pathname = usePathname();
	const drag = useMailDrag();
	const [sectionOpen, toggleSection] = useSectionOpen("mailflare:nav:labels-section-open");
	const [creating, setCreating] = useState(false);
	const [newName, setNewName] = useState("");
	const [editingId, setEditingId] = useState<string | null>(null);
	const [editingName, setEditingName] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [dropOverId, setDropOverId] = useState<string | null>(null);
	const [labelDropTarget, setLabelDropTarget] = useState<{ id: string; position: "before" | "after" } | null>(null);
	const [contextMenu, setContextMenu] = useState<{ labelId: string; x: number; y: number } | null>(null);
	const createInputRef = useRef<HTMLInputElement>(null);
	const editInputRef = useRef<HTMLInputElement>(null);
	const activeLabelId = pathname.match(/^\/labels\/([^/]+)/)?.[1];
	const messageDrag = drag?.kind === "messages" ? drag : null;
	const labelDrag = drag?.kind === "label" ? drag : null;

	useEffect(() => {
		if (!creating) return;
		const frame = requestAnimationFrame(() => createInputRef.current?.focus());
		return () => cancelAnimationFrame(frame);
	}, [creating]);

	async function saveCreate() {
		if (!canManage) return;
		const name = newName.trim();
		if (!name || !mailboxId) {
			setNewName("");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			await createLabel(mailboxId, { name });
			setNewName("");
			setCreating(false);
		} catch (caught) {
			setError(labelErrorText(t, caught, "label.changeFailed"));
		} finally {
			setBusy(false);
		}
	}

	function startRename(label: MailLabel) {
		if (!canManage) return;
		setError(null);
		setEditingId(label.id);
		setEditingName(label.name);
		requestAnimationFrame(() => {
			editInputRef.current?.focus();
			editInputRef.current?.select();
		});
	}

	async function saveRename(label: MailLabel) {
		if (!canManage) return;
		const name = editingName.trim();
		if (!name || name === label.name) {
			setEditingId(null);
			return;
		}
		setBusy(true);
		setError(null);
		try {
			await updateLabel(label.id, { name });
			setEditingId(null);
		} catch (caught) {
			setError(labelErrorText(t, caught, "label.changeFailed"));
		} finally {
			setBusy(false);
		}
	}

	async function changeColor(label: MailLabel, color: string) {
		if (!canManage || label.color === color || busy) return;
		setBusy(true);
		setError(null);
		try {
			await updateLabel(label.id, { color });
		} catch (caught) {
			setError(labelErrorText(t, caught, "label.changeFailed"));
		} finally {
			setBusy(false);
		}
	}

	async function removeLabel(label: MailLabel) {
		if (!canManage) return;
		if (!await confirmDestructive(t("navigation.deleteLabelConfirm", { name: label.name }))) return;
		setBusy(true);
		setError(null);
		try {
			await deleteLabel(label.id);
			if (activeLabelId === label.id) router.push("/inbox");
		} catch (caught) {
			setError(labelErrorText(t, caught, "label.changeFailed"));
		} finally {
			setBusy(false);
		}
	}

	async function applyOrderUpdates(updates: Array<{ id: string; sortOrder: number }>) {
		for (const entry of updates) await updateLabel(entry.id, { sortOrder: entry.sortOrder });
	}

	async function moveLabelOrderBy(label: MailLabel, direction: -1 | 1) {
		if (!canManage || busy) return;
		const updates = moveLabelOrder(labels, label.id, direction);
		if (updates.length === 0) return;
		setBusy(true);
		setError(null);
		try {
			await applyOrderUpdates(updates);
		} catch (caught) {
			setError(labelErrorText(t, caught, "label.changeFailed"));
		} finally {
			setBusy(false);
		}
	}

	async function reorderLabelOnDrop(movingId: string, targetId: string, position: "before" | "after") {
		if (!canManage || busy || movingId === targetId) return;
		const updates = reorderLabelOrder(labels, movingId, targetId, position);
		if (updates.length === 0) return;
		setBusy(true);
		setError(null);
		try {
			await applyOrderUpdates(updates);
		} catch (caught) {
			setError(labelErrorText(t, caught, "label.changeFailed"));
		} finally {
			setBusy(false);
		}
	}

	function labelDropPosition(event: ReactDragEvent<HTMLDivElement>): "before" | "after" {
		const rect = event.currentTarget.getBoundingClientRect();
		return event.clientY < rect.top + rect.height / 2 ? "before" : "after";
	}

	function onDragOverRow(event: ReactDragEvent<HTMLDivElement>, label: MailLabel) {
		const active = drag ?? dragPayloadFrom(event.dataTransfer);
		if (!active) return;
		if (active.kind === "messages") {
			if (!canLabel) return;
			event.preventDefault();
			event.stopPropagation();
			event.dataTransfer.dropEffect = "copy";
			setDropOverId(label.id);
			return;
		}
		if (active.kind === "label") {
			if (!canManage || active.labelId === label.id) return;
			event.preventDefault();
			event.stopPropagation();
			event.dataTransfer.dropEffect = "move";
			setLabelDropTarget({ id: label.id, position: labelDropPosition(event) });
		}
	}

	function onDropRow(event: ReactDragEvent<HTMLDivElement>, label: MailLabel) {
		const active = drag ?? dragPayloadFrom(event.dataTransfer);
		if (!active) return;
		if (active.kind === "messages") {
			if (!canLabel) return;
			setDropOverId(null);
			setLabelDropTarget(null);
			event.preventDefault();
			event.stopPropagation();
			endMailDrag();
			void setMessageLabels(active.messageIds, { add: [label.id] }).catch((caught) => {
				setError(labelErrorText(t, caught, "label.changeFailed"));
			});
			return;
		}
		if (active.kind === "label") {
			if (!canManage || active.labelId === label.id) return;
			const position = labelDropPosition(event);
			event.preventDefault();
			event.stopPropagation();
			setDropOverId(null);
			setLabelDropTarget(null);
			endMailDrag();
			void reorderLabelOnDrop(active.labelId, label.id, position);
		}
	}

	function menuItems(label: MailLabel) {
		const ordered = orderedLabels(labels);
		const index = ordered.findIndex((row) => row.id === label.id);
		return (
			<>
				<DropdownMenuItem icon={<Edit02 size={16} />} onSelect={() => startRename(label)}>{t("navigation.editLabel")}</DropdownMenuItem>
				<DropdownMenuSub>
					<DropdownMenuSubTrigger icon={<Palette size={16} />}>{t("navigation.color")}</DropdownMenuSubTrigger>
					<DropdownMenuSubContent className="grid min-w-0 grid-cols-4 gap-1 p-3">
						{FOLDER_COLOR_OPTIONS.map((option) => (
							<DropdownMenuItem
								key={option.value}
								inset={false}
								aria-label={t(folderColorKeys[option.value])}
								aria-current={label.color === option.value || undefined}
								title={t(folderColorKeys[option.value])}
								className="flex h-7 w-7 items-center justify-center rounded-full p-0"
								onSelect={() => void changeColor(label, option.value)}
							>
								<span aria-hidden="true" className={clsx("h-5 w-5 rounded-full", label.color === option.value && "ring-2 ring-line-strong ring-offset-2")} style={{ backgroundColor: option.value }} />
							</DropdownMenuItem>
						))}
					</DropdownMenuSubContent>
				</DropdownMenuSub>
				<DropdownMenuItem icon={<ArrowUp size={16} />} disabled={busy || index <= 0} onSelect={() => void moveLabelOrderBy(label, -1)}>{t("labels.moveUp")}</DropdownMenuItem>
				<DropdownMenuItem icon={<ArrowDown size={16} />} disabled={busy || index < 0 || index >= ordered.length - 1} onSelect={() => void moveLabelOrderBy(label, 1)}>{t("labels.moveDown")}</DropdownMenuItem>
				<DropdownMenuSeparator />
				<DropdownMenuItem destructive icon={<Trash2 size={16} />} onSelect={() => void removeLabel(label)}>{t("common.delete")}</DropdownMenuItem>
			</>
		);
	}

	function onRowKeyDown(event: ReactKeyboardEvent<HTMLDivElement>, label: MailLabel) {
		if (event.target !== event.currentTarget) return;
		if (event.key === "F2") {
			event.preventDefault();
			startRename(label);
		} else if (event.key === "Enter" && !editingId) {
			event.preventDefault();
			router.push(`/labels/${encodeURIComponent(label.id)}`);
		}
	}

	const contextLabel = contextMenu ? labels.find((label) => label.id === contextMenu.labelId) ?? null : null;

	return (
		<>
			<NavSectionHeader label={t("navigation.labels")} open={sectionOpen} onToggle={toggleSection}>
				{canManage && (
					<button
						type="button"
						onClick={() => { if (!sectionOpen) toggleSection(); setError(null); setCreating(true); }}
						disabled={!mailboxId || busy}
						aria-label={t("navigation.createLabel")}
						title={t("navigation.createLabel")}
						className="grid size-7 place-items-center rounded-control text-fg-secondary transition-colors hover:bg-surface-muted hover:text-fg disabled:opacity-40 max-md:size-11"
					>
						<Plus className="h-4 w-4" aria-hidden="true" />
					</button>
				)}
			</NavSectionHeader>
			{sectionOpen && (
				<div role="list" aria-label={t("navigation.labels")} className="flex flex-col gap-px">
					{creating && canManage && (
						<form
							className="flex min-h-9 items-center gap-3 rounded-control px-2.5 max-md:min-h-11"
							onSubmit={(event) => {
								event.preventDefault();
								void saveCreate();
							}}
						>
							<span aria-hidden="true" className="grid size-[18px] shrink-0 place-items-center">
								<span className="size-2.5 rounded-full bg-accent" />
							</span>
							<Input
								ref={createInputRef}
								aria-label={t("navigation.labelName")}
								placeholder={t("navigation.labelName")}
								value={newName}
								disabled={busy}
								onChange={(event) => setNewName(event.target.value)}
								onKeyDown={(event) => {
									event.stopPropagation();
									if (event.key === "Escape") {
										event.preventDefault();
										setCreating(false);
										setNewName("");
									}
								}}
								className="h-7 min-w-0 flex-1 px-1.5 text-[13px]"
							/>
							<button type="submit" disabled={busy || !newName.trim()} aria-label={t("common.save")} title={t("common.save")} className="grid size-6 shrink-0 place-items-center rounded-control text-fg-secondary hover:bg-surface-muted hover:text-fg disabled:opacity-40">
								<Check size={14} aria-hidden="true" />
							</button>
							<button type="button" onClick={() => { setCreating(false); setNewName(""); }} aria-label={t("common.cancel")} title={t("common.cancel")} className="grid size-6 shrink-0 place-items-center rounded-control text-fg-secondary hover:bg-surface-muted hover:text-fg">
								<X size={14} aria-hidden="true" />
							</button>
						</form>
					)}
					{labels.length === 0 && !creating && (
						<div className="px-2.5 py-1.5 text-xs text-fg-secondary">{t("navigation.noLabels")}</div>
					)}
					{orderedLabels(labels).map((label) => {
						const active = activeLabelId === label.id;
						const count = counts.labels?.[label.id]?.unread ?? 0;
						const hovered = dropOverId === label.id && messageDrag && canLabel;
						const dimmed = drag && drag.kind !== "label" && (!messageDrag || !canLabel);
						const editing = editingId === label.id;
						const draggingLabel = labelDrag?.labelId === label.id;
						const labelReorderTarget = labelDrag && canManage && !draggingLabel && labelDropTarget?.id === label.id;
						const rowClass = clsx(
							"group/row relative flex min-h-9 min-w-0 items-center gap-3 rounded-control px-2.5 text-start text-sm tracking-[-0.003em] text-fg transition-colors max-md:min-h-11",
							active ? "bg-accent-selected font-medium" : "hover:bg-surface-muted",
							dimmed && "opacity-40",
							messageDrag && !hovered && "bg-accent-tint",
							hovered && "bg-accent-tint ring-1 ring-focus",
							draggingLabel && "opacity-50",
							labelReorderTarget && "bg-accent-tint ring-1 ring-focus",
						);
						return (
							<div
								key={label.id}
								role="listitem"
								tabIndex={editing ? -1 : 0}
								aria-current={active ? "page" : undefined}
								draggable={canManage && !editing && !busy}
								onKeyDown={(event) => onRowKeyDown(event, label)}
								onClick={(event) => {
									if (editing) return;
									if ((event.target as HTMLElement).closest("a,button,input,form")) return;
									router.push(`/labels/${encodeURIComponent(label.id)}`);
								}}
								onContextMenu={(event) => {
									if (editing || !canManage) return;
									event.preventDefault();
									setContextMenu({ labelId: label.id, x: event.clientX, y: event.clientY });
								}}
								onDragStart={(event) => {
									if (!canManage || editing || busy) return;
									event.stopPropagation();
									startMailDrag({ kind: "label", labelId: label.id, mailboxId });
									setLabelDragData(event.dataTransfer, label.id);
								}}
								onDragEnd={() => {
									setDropOverId(null);
									setLabelDropTarget(null);
									endMailDrag();
								}}
								onDragEnter={(event) => {
									const active = drag ?? dragPayloadFrom(event.dataTransfer);
									if (!active || active.kind !== "messages" || !canLabel) return;
									event.preventDefault();
									setDropOverId(label.id);
								}}
								onDragOver={(event) => onDragOverRow(event, label)}
								onDragLeave={(event) => {
									if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
									if (dropOverId === label.id) setDropOverId(null);
									if (labelDropTarget?.id === label.id) setLabelDropTarget(null);
								}}
								onDrop={(event) => onDropRow(event, label)}
								className={rowClass}
							>
								{labelDrag && canManage && !draggingLabel && (
									<>
										<span aria-hidden="true" className={clsx("pointer-events-none absolute inset-x-2 top-0 h-0.5 rounded-full bg-accent", labelReorderTarget && labelDropTarget?.position === "before" ? "opacity-100" : "opacity-0")} />
										<span aria-hidden="true" className={clsx("pointer-events-none absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-accent", labelReorderTarget && labelDropTarget?.position === "after" ? "opacity-100" : "opacity-0")} />
									</>
								)}
								<span aria-hidden="true" className="grid size-[18px] shrink-0 place-items-center">
									<span className="size-2.5 rounded-full" style={{ backgroundColor: label.color }} />
								</span>
								{editing ? (
									<form
										className="flex min-w-0 flex-1 items-center"
										onClick={(event) => event.stopPropagation()}
										onSubmit={(event) => {
											event.preventDefault();
											void saveRename(label);
										}}
									>
										<Input
											ref={editInputRef}
											aria-label={t("navigation.labelName")}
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
										href={`/labels/${encodeURIComponent(label.id)}`}
										tabIndex={-1}
										draggable={canManage && !editing && !busy}
										title={label.name}
										className="min-w-0 flex-1 truncate text-sm leading-5 outline-none"
									>
										{label.name}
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
													aria-label={`${t("navigation.labelOptions")}: ${label.name}`}
													title={t("navigation.labelOptions")}
													className="pointer-events-none grid size-6 place-items-center rounded-control p-0 text-fg-secondary opacity-0 hover:bg-surface hover:text-fg focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100 data-[state=open]:pointer-events-auto data-[state=open]:opacity-100 max-md:pointer-events-auto max-md:size-11 max-md:opacity-100"
												>
													<MoreVerticalOutline size={14} weight="fill" aria-hidden="true" />
												</IconButton>
											</DropdownMenuTrigger>
											<DropdownMenuContent side="right" align="start" className="w-48">{menuItems(label)}</DropdownMenuContent>
										</DropdownMenu>
									</span>
								)}
								{hovered && (
									<span role="status" className="pointer-events-none absolute start-5 top-[calc(100%+2px)] z-50 max-w-[180px] truncate rounded-lg bg-fg px-2.5 py-1.5 text-xs font-medium text-canvas shadow-flyout">
										{t("labels.dropLabel", { name: label.name })}
									</span>
								)}
							</div>
						);
					})}
				</div>
			)}
			{sectionOpen && error && <p role="alert" className="px-2.5 py-1.5 text-xs text-danger">{error}</p>}
			{contextMenu && contextLabel && (
				<DropdownMenu modal={false} open onOpenChange={(next) => { if (!next) setContextMenu(null); }}>
					<DropdownMenuTrigger asChild>
						<span aria-hidden="true" style={{ position: "fixed", left: contextMenu.x, top: contextMenu.y, width: 1, height: 1 }} />
					</DropdownMenuTrigger>
					<DropdownMenuContent side="bottom" align="start" className="w-48">{menuItems(contextLabel)}</DropdownMenuContent>
				</DropdownMenu>
			)}
		</>
	);
}
