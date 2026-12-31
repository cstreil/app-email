"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { Plus, Search } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { useSelectedMailbox } from "@mailflare/plugin-sdk/host/components/mailbox-provider";
import { Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Input } from "@mailflare/plugin-sdk/host/design-system";
import { DEFAULT_FOLDER_COLOR } from "@mailflare/plugin-sdk/host/lib/folders/colors";
import type { LabelChip } from "@mailflare/plugin-sdk/host/lib/labels/types";
import { canManageMailbox } from "@mailflare/plugin-sdk/host/lib/mailboxes/permissions";
import { createLabel, getLabelsForMessages, setMessageLabels, type MailLabel } from "../../lib/labels/client";
import { useMailboxLabels } from "../messages/use-mailbox-folders";
import { labelErrorText } from "../messages/organize-actions";

type CheckState = "none" | "some" | "all";

function TriStateCheckbox({ state, disabled, onChange, labelId, inputRef }: { state: CheckState; disabled: boolean; onChange: (next: boolean) => void; labelId: string; inputRef?: Ref<HTMLInputElement> }) {
	const localRef = useRef<HTMLInputElement>(null);
	useEffect(() => {
		const input = localRef.current;
		if (input) input.indeterminate = state === "some";
	}, [state]);
	return (
		<Checkbox
			ref={(node) => {
				localRef.current = node;
				if (typeof inputRef === "function") inputRef(node);
				else if (inputRef && typeof inputRef === "object") (inputRef as { current: HTMLInputElement | null }).current = node;
			}}
			id={labelId}
			checked={state === "all"}
			aria-checked={state === "some" ? "mixed" : state === "all"}
			disabled={disabled}
			onChange={(event) => onChange(event.target.checked)}
		/>
	);
}

function stateOf(applied: Map<string, LabelChip[]> | null, messageIds: string[], labelId: string): CheckState {
	if (!applied || messageIds.length === 0) return "none";
	let count = 0;
	for (const id of messageIds) if (applied.get(id)?.some((label) => label.id === labelId)) count += 1;
	if (count === 0) return "none";
	if (count === messageIds.length) return "all";
	return "some";
}

/** Ticks labels on or off for one or several messages; creating a label applies it straight away. */
export function MessageLabelsDialog({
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
	const { selectedMailbox, mailboxes } = useSelectedMailbox();
	const mailboxId = mailboxIdProp ?? selectedMailbox?.id;
	const permission = mailboxes.find((mailbox) => mailbox.id === mailboxId)?.permission
		?? (mailboxId === selectedMailbox?.id ? selectedMailbox?.permission : undefined);
	const canManage = canManageMailbox(permission);
	const fetchedLabels = useMailboxLabels(open ? mailboxId : undefined);
	const [createdLabels, setCreatedLabels] = useState<MailLabel[]>([]);
	const [applied, setApplied] = useState<Map<string, LabelChip[]> | null>(null);
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const [pendingId, setPendingId] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const listId = useId();
	const idsKey = messageIds.join("\u0000");

	useEffect(() => {
		if (!open) return;
		setQuery("");
		setActive(0);
		setError(null);
		setApplied(null);
		let cancelled = false;
		getLabelsForMessages(messageIds)
			.then((map) => {
				if (!cancelled) setApplied(map);
			})
			.catch(() => {
				if (!cancelled) setApplied(new Map());
			});
		const frame = requestAnimationFrame(() => inputRef.current?.focus());
		return () => {
			cancelled = true;
			cancelAnimationFrame(frame);
		};
	// eslint-disable-next-line react-hooks/exhaustive-deps -- idsKey covers the list contents.
	}, [idsKey, open]);

	const labels = useMemo(() => {
		const map = new Map<string, MailLabel>();
		for (const label of fetchedLabels) map.set(label.id, label);
		for (const label of createdLabels) map.set(label.id, label);
		return [...map.values()].sort((a, b) => (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name));
	}, [createdLabels, fetchedLabels]);

	const trimmed = query.trim();
	const filtered = useMemo(() => {
		const needle = trimmed.toLowerCase();
		return needle ? labels.filter((label) => label.name.toLowerCase().includes(needle)) : labels;
	}, [labels, trimmed]);
	const exact = labels.find((label) => label.name.toLowerCase() === trimmed.toLowerCase());
	const canCreate = canManage && trimmed.length > 0 && !exact;
	const totalRows = filtered.length + (canCreate ? 1 : 0);

	useEffect(() => {
		if (active >= totalRows) setActive(Math.max(0, totalRows - 1));
	}, [active, totalRows]);

	useEffect(() => {
		if (!open || totalRows === 0) return;
		const index = Math.min(Math.max(active, 0), totalRows - 1);
		document.getElementById(`${listId}-${index}`)?.scrollIntoView?.({ block: "nearest" });
	}, [active, listId, open, totalRows]);

	useEffect(() => {
		if (!open) setCreatedLabels([]);
	}, [open]);

	function setLabelForMessages(label: LabelChip, present: boolean) {
		setApplied((current) => {
			const next = new Map(current ?? []);
			for (const id of messageIds) {
				const existing = next.get(id) ?? [];
				const without = existing.filter((item) => item.id !== label.id);
				next.set(id, present ? [...without, label] : without);
			}
			return next;
		});
	}

	async function toggle(label: MailLabel, nextPresent: boolean) {
		if (pendingId || messageIds.length === 0) return;
		const before = applied;
		setPendingId(label.id);
		setError(null);
		setLabelForMessages(label, nextPresent);
		try {
			await setMessageLabels(messageIds, nextPresent ? { add: [label.id] } : { remove: [label.id] });
			onDone?.();
		} catch (caught) {
			setApplied(before);
			setError(labelErrorText(t, caught, "label.changeFailed"));
		} finally {
			setPendingId(null);
		}
	}

	async function createAndApply() {
		const name = trimmed;
		if (!canManage || !name || !mailboxId || creating || messageIds.length === 0) return;
		setCreating(true);
		setError(null);
		try {
			const created = await createLabel(mailboxId, { name, color: DEFAULT_FOLDER_COLOR });
			setCreatedLabels((current) => [...current.filter((label) => label.id !== created.id), created]);
			setQuery("");
			await setMessageLabels(messageIds, { add: [created.id] });
			setLabelForMessages(created, true);
			onDone?.();
		} catch (caught) {
			setError(labelErrorText(t, caught, "label.changeFailed"));
		} finally {
			setCreating(false);
		}
	}

	function activate(index: number) {
		if (index < filtered.length) {
			const label = filtered[index];
			const state = stateOf(applied, messageIds, label.id);
			void toggle(label, state !== "all");
			return;
		}
		if (canCreate) void createAndApply();
	}

	function onInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			if (totalRows === 0) return;
			event.preventDefault();
			const delta = event.key === "ArrowDown" ? 1 : -1;
			setActive((current) => (current + delta + totalRows) % totalRows);
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();
			activate(active >= 0 && active < totalRows ? active : 0);
		}
	}

	return (
		<Dialog open={open} onOpenChange={(next) => { if (!next) { setError(null); setCreatedLabels([]); } onOpenChange(next); }}>
			<DialogContent className="sm:max-w-[420px] max-md:inset-x-0 max-md:bottom-0 max-md:top-auto max-md:left-0 max-md:max-h-[85dvh] max-md:w-full max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-b-none max-md:rounded-t-panel max-md:pb-[max(1.25rem,env(safe-area-inset-bottom))]">
				<DialogHeader>
					<DialogTitle>{t("navigation.labels")}</DialogTitle>
					<DialogDescription className="sr-only">{t("label.description")}</DialogDescription>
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
						aria-activedescendant={totalRows > 0 ? `${listId}-${Math.min(active, totalRows - 1)}` : undefined}
						aria-label={t("labels.search")}
						placeholder={t("labels.search")}
						value={query}
						onChange={(event) => { setQuery(event.target.value); setActive(0); }}
						onKeyDown={onInputKeyDown}
						className="ps-9"
						autoComplete="off"
					/>
				</div>
				<ul id={listId} role="listbox" aria-label={t("navigation.labels")} aria-multiselectable="true" className="max-h-[min(360px,50dvh)] space-y-0.5 overflow-y-auto">
					{filtered.map((label, index) => {
						const state = stateOf(applied, messageIds, label.id);
						const selected = index === active;
						const inputId = `${listId}-label-${label.id}`;
						return (
							<li key={label.id} id={`${listId}-${index}`} role="option" aria-selected={selected} aria-label={label.name}>
								<label
									htmlFor={inputId}
									onMouseEnter={() => setActive(index)}
									className={`flex min-h-10 cursor-pointer items-center gap-2.5 rounded-control px-2.5 text-start text-sm text-fg transition-colors max-md:min-h-11 ${selected ? "bg-accent-selected" : "hover:bg-surface-muted"}`}
								>
									<TriStateCheckbox
										state={state}
										labelId={inputId}
										disabled={pendingId !== null || creating || applied === null}
										onChange={(next) => void toggle(label, next)}
									/>
									<span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ backgroundColor: label.color }} />
									<span className="min-w-0 flex-1 truncate">{label.name}</span>
								</label>
							</li>
						);
					})}
					{canCreate && (
						<li role="presentation">
							<button
								id={`${listId}-${filtered.length}`}
								type="button"
								role="option"
								aria-selected={active === filtered.length}
								onMouseEnter={() => setActive(filtered.length)}
								onClick={() => void createAndApply()}
								disabled={creating}
								className={`flex min-h-10 w-full items-center gap-2.5 rounded-control px-2.5 text-start text-sm text-fg transition-colors max-md:min-h-11 ${active === filtered.length ? "bg-accent-selected" : "hover:bg-surface-muted"}`}
							>
								<Plus size={16} className="shrink-0 text-fg-secondary" aria-hidden="true" />
								<span className="min-w-0 flex-1 truncate">{t("labels.create", { name: trimmed })}</span>
							</button>
						</li>
					)}
				</ul>
				{!trimmed && labels.length === 0 && (
					<p className="px-1 py-2 text-sm text-fg-muted">{t("navigation.noLabels")}</p>
				)}
				{error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
				<div className="mt-3 flex justify-end">
					<Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t("common.done")}</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
