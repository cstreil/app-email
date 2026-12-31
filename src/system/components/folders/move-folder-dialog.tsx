"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Folder, Search } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Input } from "@mailflare/plugin-sdk/host/design-system";
import { folderMoveTargets, type FolderRow } from "./folder-utils";

/** Picks the new parent of a folder (top level or another folder) for keyboard and phone use. */
export function MoveFolderDialog({
	open,
	onOpenChange,
	folder,
	folders,
	onMove,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	folder: { id: string; name: string } | null;
	folders: FolderRow[];
	onMove: (parentId: string | null) => Promise<void> | void;
}) {
	const { t } = useLanguage();
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const listId = useId();

	useEffect(() => {
		if (!open) return;
		setQuery("");
		setActive(0);
		setError(null);
		const frame = requestAnimationFrame(() => inputRef.current?.focus());
		return () => cancelAnimationFrame(frame);
	}, [open]);

	const items = useMemo(() => (folder ? folderMoveTargets(folders, folder.id, query) : []), [folder, folders, query]);

	useEffect(() => {
		if (active >= items.length) setActive(Math.max(0, items.length - 1));
	}, [active, items.length]);

	useEffect(() => {
		if (!open || items.length === 0) return;
		document.getElementById(`${listId}-${Math.min(Math.max(active, 0), items.length - 1)}`)?.scrollIntoView?.({ block: "nearest" });
	}, [active, items.length, listId, open]);

	async function choose(parentId: string | null) {
		if (pending) return;
		setPending(true);
		setError(null);
		try {
			await onMove(parentId);
			onOpenChange(false);
		} catch {
			setError(t("actions.error.update"));
		} finally {
			setPending(false);
		}
	}

	function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			if (items.length === 0) return;
			event.preventDefault();
			const delta = event.key === "ArrowDown" ? 1 : -1;
			setActive((current) => (current + delta + items.length) % items.length);
			return;
		}
		if (event.key === "Enter" && items.length > 0) {
			event.preventDefault();
			void choose(items[Math.min(active, items.length - 1)].id);
		}
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-[440px] max-md:inset-x-0 max-md:bottom-0 max-md:top-auto max-md:left-0 max-md:max-h-[85dvh] max-md:w-full max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-b-none max-md:rounded-t-panel max-md:pb-[max(1.25rem,env(safe-area-inset-bottom))]">
				<DialogHeader>
					<DialogTitle>{t("folders.moveDialogTitle")}</DialogTitle>
					<DialogDescription>
						{folder ? `${folder.name} — ${t("folders.moveDialogDescription")}` : t("folders.moveDialogDescription")}
					</DialogDescription>
				</DialogHeader>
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
						onKeyDown={onKeyDown}
						className="ps-9"
						autoComplete="off"
					/>
				</div>
				<ul id={listId} role="listbox" aria-label={t("folders.moveDialogTitle")} className="max-h-[min(340px,50dvh)] space-y-0.5 overflow-y-auto">
					{items.map((item, index) => (
						<li key={item.id ?? "__top"} role="presentation">
							<button
								id={`${listId}-${index}`}
								type="button"
								role="option"
								aria-selected={index === active}
								onMouseEnter={() => setActive(index)}
								onClick={() => void choose(item.id)}
								disabled={pending}
								className={`flex min-h-10 w-full items-center gap-2.5 rounded-control px-2.5 text-start text-sm text-fg transition-colors max-md:min-h-11 ${index === active ? "bg-accent-selected" : "hover:bg-surface-muted"}`}
							>
								<Folder size={17} className="shrink-0 text-fg-secondary" aria-hidden="true" />
								<span className="min-w-0 flex-1 truncate">
									{item.id === null ? t("folders.moveToTop") : item.name}
								</span>
								{item.id !== null && item.path !== item.name && (
									<span className="min-w-0 max-w-[55%] truncate text-xs text-fg-muted">{item.path}</span>
								)}
							</button>
						</li>
					))}
				</ul>
				{error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
				<div className="mt-3 flex justify-end">
					<Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>{t("common.cancel")}</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
