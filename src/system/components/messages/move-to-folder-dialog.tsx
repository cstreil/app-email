"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Archive, Folder, FolderPlus, Inbox, Search, ShieldAlert, Trash2 } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { useSelectedMailbox } from "@mailflare/plugin-sdk/host/components/mailbox-provider";
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Input, Label, Select } from "@mailflare/plugin-sdk/host/design-system";
import { createFolder, fetchFolders } from "../../lib/folders/client";
import { flattenFolders, searchFolders, type FolderRow } from "../folders/folder-utils";
import { folderErrorText, moveMessagesToFolder, moveMessagesToSystemFolder } from "./organize-actions";

type SystemTarget = { key: "inbox" | "archive" | "spam" | "trash"; nameKey: "navigation.inbox" | "navigation.archived" | "navigation.spam" | "navigation.trash"; icon: typeof Inbox };

const SYSTEM_TARGETS: SystemTarget[] = [
	{ key: "inbox", nameKey: "navigation.inbox", icon: Inbox },
	{ key: "archive", nameKey: "navigation.archived", icon: Archive },
	{ key: "spam", nameKey: "navigation.spam", icon: ShieldAlert },
	{ key: "trash", nameKey: "navigation.trash", icon: Trash2 },
];

type ListItem =
	| { type: "system"; key: string; name: string; icon: typeof Inbox; target: SystemTarget }
	| { type: "folder"; key: string; id: string; name: string; parentPath: string; color?: string }
	| { type: "new" };

/** Picks a destination folder or system folder (or makes a new folder) and moves the messages there. */
export function MoveToFolderDialog({
	open,
	onOpenChange,
	messageIds,
	onDone,
	mailboxId: mailboxIdProp,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	messageIds: string[];
	onDone?: () => void;
	/** The mailbox of the message; defaults to the selected mailbox. */
	mailboxId?: string;
}) {
	const { t } = useLanguage();
	const { selectedMailbox } = useSelectedMailbox();
	const mailboxId = mailboxIdProp ?? selectedMailbox?.id;
	const [folders, setFolders] = useState<FolderRow[]>([]);
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const [newName, setNewName] = useState("");
	const [newParentId, setNewParentId] = useState("");
	const inputRef = useRef<HTMLInputElement>(null);
	const newNameRef = useRef<HTMLInputElement>(null);
	const listId = useId();

	useEffect(() => {
		if (!open) return;
		setQuery("");
		setActive(0);
		setError(null);
		setCreating(false);
		let cancelled = false;
		if (!mailboxId) return;
		const load = () => {
			fetchFolders(mailboxId)
				.then((next) => {
					if (!cancelled) setFolders(next);
				})
				.catch(() => undefined);
		};
		load();
		window.addEventListener("mailflare:folders-changed", load);
		return () => {
			cancelled = true;
			window.removeEventListener("mailflare:folders-changed", load);
		};
	}, [mailboxId, open]);

	useEffect(() => {
		if (!open || creating) return;
		const frame = requestAnimationFrame(() => inputRef.current?.focus());
		return () => cancelAnimationFrame(frame);
	}, [creating, open]);

	useEffect(() => {
		if (!creating) return;
		const frame = requestAnimationFrame(() => newNameRef.current?.focus());
		return () => cancelAnimationFrame(frame);
	}, [creating]);

	const items = useMemo<ListItem[]>(() => {
		const needle = query.trim().toLowerCase();
		const next: ListItem[] = [];
		for (const target of SYSTEM_TARGETS) {
			const name = t(target.nameKey);
			if (needle && !name.toLowerCase().includes(needle)) continue;
			next.push({ type: "system", key: target.key, name, icon: target.icon, target });
		}
		for (const folder of searchFolders(folders, query)) {
			next.push({ type: "folder", key: `folder:${folder.id}`, id: folder.id, name: folder.name, parentPath: folder.parentPath, color: folder.color });
		}
		next.push({ type: "new" });
		return next;
	}, [folders, query, t]);

	useEffect(() => {
		if (active >= items.length) setActive(Math.max(0, items.length - 1));
	}, [active, items.length]);

	useEffect(() => {
		if (!open || items.length === 0) return;
		document.getElementById(`${listId}-${Math.min(Math.max(active, 0), items.length - 1)}`)?.scrollIntoView?.({ block: "nearest" });
	}, [active, items.length, listId, open]);

	async function choose(item: ListItem) {
		if (item.type === "new") {
			setCreating(true);
			setNewName(query.trim());
			setNewParentId("");
			setError(null);
			return;
		}
		if (pending || messageIds.length === 0) return;
		setPending(true);
		setError(null);
		try {
			if (item.type === "system") await moveMessagesToSystemFolder(messageIds, item.target.key);
			else await moveMessagesToFolder(messageIds, item.id);
			onOpenChange(false);
			onDone?.();
		} catch (caught) {
			setError(folderErrorText(t, caught, "actions.error.update"));
		} finally {
			setPending(false);
		}
	}

	async function createAndMove() {
		const name = newName.trim();
		if (!name || !mailboxId || pending) return;
		setPending(true);
		setError(null);
		try {
			const created = await createFolder(mailboxId, { name, parentId: newParentId || null });
			await moveMessagesToFolder(messageIds, created.id);
			onOpenChange(false);
			onDone?.();
		} catch (caught) {
			setError(folderErrorText(t, caught, "actions.error.update"));
		} finally {
			setPending(false);
		}
	}

	function onInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			if (items.length === 0) return;
			event.preventDefault();
			const delta = event.key === "ArrowDown" ? 1 : -1;
			setActive((current) => (current + delta + items.length) % items.length);
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();
			const item = items[active] ?? items[0];
			if (item) void choose(item);
		}
	}

	return (
		<Dialog open={open} onOpenChange={(next) => { if (!next) setError(null); onOpenChange(next); }}>
			<DialogContent className="sm:max-w-[460px] max-md:inset-x-0 max-md:bottom-0 max-md:top-auto max-md:left-0 max-md:max-h-[85dvh] max-md:w-full max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-b-none max-md:rounded-t-panel max-md:pb-[max(1.25rem,env(safe-area-inset-bottom))]">
				<DialogHeader>
					<DialogTitle>{t("common.moveTo")}</DialogTitle>
					<DialogDescription className="sr-only">{t("common.moveSelected")}</DialogDescription>
				</DialogHeader>
				{creating ? (
					<form
						className="space-y-4"
						onSubmit={(event) => {
							event.preventDefault();
							void createAndMove();
						}}
					>
						<div className="space-y-2">
							<Label htmlFor="move-new-folder-name">{t("navigation.folderName")}</Label>
							<Input
								ref={newNameRef}
								id="move-new-folder-name"
								value={newName}
								onChange={(event) => setNewName(event.target.value)}
								placeholder={t("navigation.folderExample")}
								disabled={pending}
							/>
						</div>
						<div className="space-y-2">
							<Label htmlFor="move-new-folder-parent">{t("folders.inside")}</Label>
							<Select
								id="move-new-folder-parent"
								value={newParentId}
								onChange={(event) => setNewParentId(event.target.value)}
								disabled={pending}
							>
								<option value="">{t("folders.moveToTop")}</option>
								{flattenFolders(folders).map((folder) => (
									<option key={folder.id} value={folder.id}>{folder.path}</option>
								))}
							</Select>
						</div>
						{error && <p role="alert" className="text-sm text-danger">{error}</p>}
						<div className="flex justify-end gap-2">
							<Button type="button" variant="outline" onClick={() => { setCreating(false); setError(null); }} disabled={pending}>
								{t("common.cancel")}
							</Button>
							<Button type="submit" disabled={!newName.trim() || pending}>
								{pending ? t("navigation.creating") : t("navigation.createFolder")}
							</Button>
						</div>
					</form>
				) : (
					<>
						<div className="relative mb-2">
							<span className="pointer-events-none absolute inset-y-0 start-3 flex items-center text-fg-muted"><Search size={16} aria-hidden="true" /></span>
							<Input
								ref={inputRef}
								type="text"
								role="combobox"
								aria-expanded="true"
								aria-controls={listId}
								aria-autocomplete="list"
								aria-activedescendant={items[active] ? `${listId}-${active}` : undefined}
								aria-label={t("common.search")}
								placeholder={t("common.search")}
								value={query}
								onChange={(event) => { setQuery(event.target.value); setActive(0); }}
								onKeyDown={onInputKeyDown}
								className="ps-9"
								autoComplete="off"
							/>
						</div>
						<ul id={listId} role="listbox" aria-label={t("common.moveTo")} className="max-h-[min(360px,50dvh)] space-y-0.5 overflow-y-auto">
							{items.map((item, index) => {
								const selected = index === active;
								if (item.type === "new") {
									return (
										<li key="new" role="presentation">
											<button
												id={`${listId}-${index}`}
												type="button"
												role="option"
												aria-selected={selected}
												onMouseEnter={() => setActive(index)}
												onClick={() => void choose(item)}
												disabled={pending}
												className={`flex min-h-10 w-full items-center gap-2.5 rounded-control px-2.5 text-start text-sm text-fg transition-colors max-md:min-h-11 ${selected ? "bg-accent-selected" : "hover:bg-surface-muted"}`}
											>
												<FolderPlus size={17} className="shrink-0 text-fg-secondary" aria-hidden="true" />
												<span className="truncate">{t("navigation.createFolder")}…</span>
											</button>
										</li>
									);
								}
								const Icon = item.type === "system" ? item.icon : Folder;
								return (
									<li key={item.key} role="presentation">
										<button
											id={`${listId}-${index}`}
											type="button"
											role="option"
											aria-selected={selected}
											onMouseEnter={() => setActive(index)}
											onClick={() => void choose(item)}
											disabled={pending}
											className={`flex min-h-10 w-full items-center gap-2.5 rounded-control px-2.5 text-start text-sm text-fg transition-colors max-md:min-h-11 ${selected ? "bg-accent-selected" : "hover:bg-surface-muted"}`}
										>
											<Icon size={17} className="shrink-0 text-fg-secondary" style={item.type === "folder" && item.color ? { color: item.color } : undefined} aria-hidden="true" />
											<span className="min-w-0 flex-1 truncate">{item.name}</span>
											{item.type === "folder" && item.parentPath && (
												<span className="min-w-0 max-w-[55%] truncate text-xs text-fg-muted">{item.parentPath}</span>
											)}
										</button>
									</li>
								);
							})}
						</ul>
						{error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}
