"use client";

import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import clsx from "clsx";
import {
	Archive,
	ArrowLeft,
	CalendarClock,
	Clock,
	FileText,
	Folder,
	Inbox,
	Search,
	Send,
	ShieldAlert,
	Sparkles,
	Star,
	Tag,
	Trash2,
	X,
} from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { useMailSearch } from "@mailflare/plugin-sdk/host/components/mail-search/mail-search-context";
import { useShortcuts } from "@mailflare/plugin-sdk/host/components/shortcuts";
import { useSelectedMailbox } from "@mailflare/plugin-sdk/host/components/mailbox-provider";
import { useCurrentUser } from "@mailflare/plugin-sdk/host/hooks/use-current-user";
import { fetchMessageList, getMessageQueryParams } from "@mailflare/plugin-sdk/host/hooks/utils";
import type { Message, MessageListFilter } from "@mailflare/plugin-sdk/host/hooks/types";
import { formatMessageListTimestamp } from "@mailflare/plugin-sdk/host/components/messages/utils";
import { formatScheduledSendTime } from "@mailflare/plugin-sdk/host/components/messages/scheduled-send-utils";
import { getUserTimeZone, zonedDateFields } from "@mailflare/plugin-sdk/host/lib/time/utils";
import type { TranslationKey } from "@mailflare/plugin-sdk/host/lib/i18n/types";
import { mailRouteScope } from "./mail-search-utils";
import {
	addRecentSearch,
	clearRecentSearches,
	readRecentSearches,
	RECENT_SEARCHES_CHANGED_EVENT,
	removeRecentSearch,
} from "./mail-search-recent";
import { useMailboxFolders, useMailboxLabels } from "../messages/use-mailbox-folders";
import { flattenFolders } from "../folders/folder-utils";
import { SenderAvatar } from "../messages/sender-avatar";

const SEARCH_DEBOUNCE_MS = 220;

const FOLDERS: Array<{ href: string; labelKey: TranslationKey; icon: typeof Inbox }> = [
	{ href: "/inbox", labelKey: "navigation.inbox", icon: Inbox },
	{ href: "/promotions", labelKey: "navigation.promotions", icon: Tag },
	{ href: "/starred", labelKey: "navigation.starred", icon: Star },
	{ href: "/snoozed", labelKey: "navigation.snoozed", icon: Clock },
	{ href: "/sent", labelKey: "navigation.sent", icon: Send },
	{ href: "/scheduled", labelKey: "navigation.scheduled", icon: CalendarClock },
	{ href: "/drafts", labelKey: "navigation.drafts", icon: FileText },
	{ href: "/archived", labelKey: "navigation.archived", icon: Archive },
	{ href: "/spam", labelKey: "navigation.spam", icon: ShieldAlert },
	{ href: "/trash", labelKey: "navigation.trash", icon: Trash2 },
];

const HIGHLIGHT_STOP: Record<string, true> = {
	von: true, label: true, mit: true, anhang: true, ungelesen: true, markiert: true, letzte: true, "7": true, tage: true, tagen: true,
	from: true, has: true, is: true, attachment: true, starred: true, unread: true, after: true, before: true, subject: true, to: true,
};

type PaletteItem =
	| { type: "mail"; message: Message }
	| { type: "label"; id: string; name: string; color: string }
	| { type: "folder"; href: string; name: string; icon: typeof Inbox }
	| { type: "customFolder"; id: string; name: string; path: string }
	| { type: "assistant"; query: string };

function highlightTokens(query: string): string[] {
	return query
		.toLowerCase()
		.split(/[^a-zäöüß0-9@._-]+/i)
		.map((token) => token.replace(/^(?:from|to|subject|label|has|is|after|before|newer|older|category|in):/, ""))
		.filter((token) => token.length >= 2 && !HIGHLIGHT_STOP[token]);
}

function highlightText(text: string, tokens: string[]): ReactNode {
	if (tokens.length === 0) return text;
	const lower = text.toLowerCase();
	let best: { index: number; length: number } | null = null;
	for (const token of tokens) {
		const index = lower.indexOf(token);
		if (index >= 0 && (!best || index < best.index || (index === best.index && token.length > best.length))) {
			best = { index, length: token.length };
		}
	}
	if (!best) return text;
	return (
		<>
			{text.slice(0, best.index)}
			<mark className="bg-transparent font-bold text-inherit">{text.slice(best.index, best.index + best.length)}</mark>
			{text.slice(best.index + best.length)}
		</>
	);
}

function nameMatches(name: string, query: string, tokens: string[]): boolean {
	const lower = name.toLowerCase();
	return lower.includes(query.toLowerCase()) || tokens.some((token) => token.length >= 3 && lower.includes(token));
}

function todayKeyForZone(): string {
	return zonedDateFields(new Date(), getUserTimeZone()).toISOString().slice(0, 10);
}

function operatorValue(input: string, operator: string): string | null {
	const match = input.match(new RegExp(`(?:^|\\s)${operator}:(?:"([^"]*)"|(\\S+))`, "i"));
	return match ? (match[1] ?? match[2] ?? "").trim() : null;
}

function withoutOperators(input: string): string {
	return input.replace(/(?:^|\s)(?:from|to|subject|label|has|is|after|before|newer|older|category|in):(?:"[^"]*"|\S+)/gi, " ").replace(/\s+/g, " ").trim();
}

function sevenDaysAgoKey(): string {
	const date = new Date(Date.now() - 7 * 86_400_000);
	return zonedDateFields(date, getUserTimeZone()).toISOString().slice(0, 10);
}

export function MailSearchInput({
	mobileEnd,
	filter = "all",
	assistantEnabled = false,
	onAskAssistant,
}: {
	mobileEnd?: boolean;
	filter?: MessageListFilter;
	assistantEnabled?: boolean;
	onAskAssistant?: (text: string) => void;
}) {
	const { t } = useLanguage();
	const { query: committedQuery, setQuery } = useMailSearch();
	const pathname = usePathname();
	const router = useRouter();
	const { selectedMailbox, mailboxes } = useSelectedMailbox();
	const user = useCurrentUser();
	const userId = user?.id ?? "anonymous";
	const folders = useMailboxFolders(selectedMailbox?.id);
	const labels = useMailboxLabels(selectedMailbox?.id);
	const route = useMemo(() => mailRouteScope(pathname), [pathname]);
	const { shortcutsEnabled, shortcutsPreferenceLoading } = useShortcuts();
	const showShortcutHints = shortcutsEnabled && !shortcutsPreferenceLoading;

	const [open, setOpen] = useState(false);
	const [input, setInput] = useState("");
	const [recent, setRecent] = useState<string[]>([]);
	const [results, setResults] = useState<Message[]>([]);
	const [loading, setLoading] = useState(false);
	const [index, setIndex] = useState(-1);
	const paletteInputRef = useRef<HTMLInputElement>(null);
	const dialogRef = useRef<HTMLDivElement>(null);
	const desktopTriggerRef = useRef<HTMLButtonElement>(null);
	const mobileTriggerRef = useRef<HTMLButtonElement>(null);

	const words = input.trim();
	const plainWords = useMemo(() => withoutOperators(words), [words]);
	const inValue = useMemo(() => operatorValue(words, "in"), [words]);
	const labelValue = useMemo(() => operatorValue(words, "label"), [words]);
	const folderQuery = inValue ?? plainWords;
	const labelQuery = labelValue ?? plainWords;
	const tokens = useMemo(() => highlightTokens(plainWords || words), [plainWords, words]);

	useEffect(() => {
		// eslint-disable-next-line react-hooks/set-state-in-effect -- localStorage is only readable on the client.
		setRecent(readRecentSearches(userId));
	}, [userId]);

	useEffect(() => {
		const reload = () => setRecent(readRecentSearches(userId));
		window.addEventListener(RECENT_SEARCHES_CHANGED_EVENT, reload);
		return () => window.removeEventListener(RECENT_SEARCHES_CHANGED_EVENT, reload);
	}, [userId]);

	const closePalette = useCallback((focusTrigger = true) => {
		setOpen(false);
		setIndex(-1);
		setInput("");
		if (focusTrigger) {
			requestAnimationFrame(() => {
				if (window.matchMedia("(max-width: 767px)").matches) mobileTriggerRef.current?.focus({ preventScroll: true });
				else desktopTriggerRef.current?.focus({ preventScroll: true });
			});
		}
	}, []);

	const openPalette = useCallback((initial?: string) => {
		setOpen(true);
		setIndex(-1);
		if (initial !== undefined) setInput(initial);
		requestAnimationFrame(() => {
			paletteInputRef.current?.focus({ preventScroll: true });
			const length = paletteInputRef.current?.value.length ?? 0;
			paletteInputRef.current?.setSelectionRange(length, length);
		});
	}, []);

	useEffect(() => {
		if (!open) return;
		const frame = requestAnimationFrame(() => {
			paletteInputRef.current?.focus({ preventScroll: true });
		});
		return () => cancelAnimationFrame(frame);
	}, [open]);

	// Escape closes from anywhere in the dialog, and Tab stays inside it.
	useEffect(() => {
		if (!open) return;
		function onKeyDown(event: KeyboardEvent) {
			if (event.key === "Escape") {
				event.preventDefault();
				closePalette();
				return;
			}
			if (event.key !== "Tab") return;
			const root = dialogRef.current;
			if (!root) return;
			const focusable = Array.from(root.querySelectorAll<HTMLElement>(
				'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
			)).filter((element) => element.getClientRects().length > 0);
			if (focusable.length === 0) return;
			const first = focusable[0];
			const last = focusable[focusable.length - 1];
			const active = document.activeElement;
			if (event.shiftKey) {
				if (active === first || !root.contains(active)) {
					event.preventDefault();
					last.focus();
				}
			} else if (active === last || !root.contains(active)) {
				event.preventDefault();
				first.focus();
			}
		}
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [closePalette, open]);

	// Close on navigation so the palette never sticks over another page.
	useEffect(() => {
		// eslint-disable-next-line react-hooks/set-state-in-effect -- the palette belongs to the page that opened it.
		setOpen(false);
		setInput("");
	}, [pathname]);

	// Live results from the real list endpoint, debounced and cancelled when outdated.
	useEffect(() => {
		if (!open || !words) {
			setResults([]);
			setLoading(false);
			return;
		}
		let cancelled = false;
		setLoading(true);
		const timer = window.setTimeout(() => {
			const params = getMessageQueryParams(route.folder, selectedMailbox?.id, {
				query: words,
				limit: 5,
				filter,
				labelId: route.labelId,
				anyFolder: route.anyFolder,
			}, route.folderId);
			fetchMessageList(params)
				.then((data) => {
					if (!cancelled) setResults((data.messages ?? []).filter((message) => message.status !== "trash" && message.status !== "spam" || route.folder === "trash" || route.folder === "spam"));
				})
				.catch(() => {
					if (!cancelled) setResults([]);
				})
				.finally(() => {
					if (!cancelled) setLoading(false);
				});
		}, SEARCH_DEBOUNCE_MS);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [filter, open, route.anyFolder, route.folder, route.folderId, route.labelId, selectedMailbox?.id, words]);

	const matchingLabels = useMemo(
		() => (words && labelQuery ? labels.filter((label) => nameMatches(label.name, labelQuery, tokens)) : []),
		[labelQuery, labels, tokens, words],
	);
	const allFolders = useMemo(() => flattenFolders(folders), [folders]);
	const matchingCustomFolders = useMemo(() => {
		if (!words || !folderQuery) return [];
		if (inValue) {
			const needle = inValue.toLowerCase();
			return allFolders.filter((folder) => folder.path.toLowerCase().includes(needle)).slice(0, 6);
		}
		return allFolders.filter((folder) => nameMatches(folder.name, folderQuery, tokens) || nameMatches(folder.path, folderQuery, tokens)).slice(0, 6);
	}, [allFolders, folderQuery, inValue, tokens, words]);
	const matchingFolders = useMemo(() => {
		if (!words) return [];
		const query = folderQuery || words;
		return FOLDERS.filter((folder) => nameMatches(t(folder.labelKey), query, tokens));
	}, [folderQuery, t, tokens, words]);

	const items = useMemo<PaletteItem[]>(() => {
		if (!words) return [];
		const next: PaletteItem[] = results.map((message) => ({ type: "mail", message }));
		for (const label of matchingLabels) next.push({ type: "label", id: label.id, name: label.name, color: label.color });
		for (const folder of matchingCustomFolders) next.push({ type: "customFolder", id: folder.id, name: folder.name, path: folder.path });
		for (const folder of matchingFolders) next.push({ type: "folder", href: folder.href, name: t(folder.labelKey), icon: folder.icon });
		if (assistantEnabled && onAskAssistant) next.push({ type: "assistant", query: words });
		return next;
	}, [assistantEnabled, matchingCustomFolders, matchingFolders, matchingLabels, onAskAssistant, results, t, words]);

	useEffect(() => {
		if (index >= items.length) setIndex(items.length - 1);
	}, [index, items.length]);

	const remember = useCallback((value: string) => {
		const next = addRecentSearch(userId, value);
		setRecent(next);
	}, [userId]);

	const commitSearch = useCallback((raw: string, openId?: string) => {
		const clean = raw.trim();
		if (!clean) return;
		remember(clean);
		setQuery(clean);
		setOpen(false);
		setIndex(-1);
		setInput("");
		if (openId) {
			const suffix = filter === "all" ? "" : `?filter=${filter}`;
			router.push(`${route.hrefPrefix}/${openId}${suffix}`);
		}
	}, [filter, remember, route.hrefPrefix, router, setQuery]);

	const pick = useCallback((item: PaletteItem) => {
		if (item.type === "mail") {
			commitSearch(words, item.message.id);
			return;
		}
		if (item.type === "assistant") {
			remember(words);
			setOpen(false);
			setInput("");
			setIndex(-1);
			onAskAssistant?.(item.query);
			return;
		}
		remember(words);
		setQuery("");
		setOpen(false);
		setInput("");
		setIndex(-1);
		const href = item.type === "label"
			? `/labels/${item.id}`
			: item.type === "customFolder"
				? `/folders/${item.id}`
				: item.href;
		router.push(href);
	}, [commitSearch, onAskAssistant, remember, router, setQuery, words]);

	function onInputKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
		if (event.key === "Escape") {
			event.preventDefault();
			closePalette();
			return;
		}
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			if (items.length === 0) return;
			event.preventDefault();
			const delta = event.key === "ArrowDown" ? 1 : -1;
			setIndex((current) => {
				if (current < 0) return delta > 0 ? 0 : items.length - 1;
				return (current + delta + items.length) % items.length;
			});
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();
			if (index >= 0 && items[index]) pick(items[index]);
			else if (words) commitSearch(words);
		}
	}

	const mailboxAddress = selectedMailbox ? `${selectedMailbox.localPart}@${selectedMailbox.hostname}` : user?.email ?? "";
	const firstLabel = labels[0];
	const firstFolder = allFolders[0];
	// At most six chips, so they still fit on one line in the 640 px search panel.
	const suggestions: Array<{ label: string; value: string }> = [
		{ label: t("list.unread"), value: "is:unread" },
		{ label: t("search.suggestionAttachment"), value: "has:attachment" },
		...(mailboxAddress ? [{ label: t("search.suggestionFrom"), value: `from:${mailboxAddress}` }] : []),
		...(firstLabel ? [{ label: t("search.suggestionLabel", { name: firstLabel.name }), value: `label:"${firstLabel.name}"` }] : []),
		{ label: "in:inbox", value: "in:inbox" },
		...(firstFolder ? [{ label: `in:"${firstFolder.path}"`, value: `in:"${firstFolder.path}"` }] : []),
		{ label: t("search.suggestionLast7Days"), value: `after:${sevenDaysAgoKey()}` },
	].slice(0, 6);
	const todayKey = todayKeyForZone();

	return (
		<>
			{/* `/` in the shortcuts menu focuses this input; focusing it opens the palette, so the key keeps working. */}
			<input
				data-mail-search-input
				aria-hidden="true"
				tabIndex={-1}
				readOnly
				className="sr-only"
				onFocus={() => openPalette()}
			/>
			<button
				ref={desktopTriggerRef}
				type="button"
				onClick={() => openPalette()}
				aria-label={t("common.search")}
				aria-haspopup="dialog"
				aria-expanded={open}
				className="hidden h-11 min-w-0 shrink-0 items-center gap-2.5 rounded-[10px] px-2.5 text-left text-sm font-normal tracking-[-0.002em] text-fg-secondary outline-none transition-colors hover:bg-surface-muted hover:text-fg focus-visible:ring-2 focus-visible:ring-focus md:inline-flex md:w-[var(--mail-list-width,384px)] md:max-w-[calc(100vw-var(--app-rail-width,0px)-var(--sidebar-width,208px)-240px)]"
			>
				<Search size={18} className="shrink-0 text-fg-secondary" aria-hidden="true" />
				<span className="min-w-0 flex-1 truncate">{t("common.search")}</span>
				{showShortcutHints && <kbd className="shrink-0 rounded-md px-1.5 py-0.5 text-xs font-medium text-fg-secondary opacity-55">/</kbd>}
			</button>
			<button
				ref={mobileTriggerRef}
				type="button"
				onClick={() => openPalette()}
				aria-label={t("common.search")}
				aria-haspopup="dialog"
				aria-expanded={open}
				className="grid size-11 shrink-0 place-items-center rounded-[10px] text-fg-secondary outline-none transition-colors hover:bg-surface-muted hover:text-fg focus-visible:ring-2 focus-visible:ring-focus md:hidden"
			>
				<Search size={20} aria-hidden="true" />
			</button>

			{open && (
				<>
					<div className="fixed inset-0 z-[135] hidden bg-scrim-search md:block" aria-hidden="true" onMouseDown={() => closePalette()} />
					<div
						ref={dialogRef}
						role="dialog"
						aria-modal="true"
						aria-label={t("search.mail")}
						className="fixed inset-0 z-[140] flex h-dvh w-full flex-col overflow-hidden rounded-none bg-surface shadow-[var(--ds-shadow-search)] md:inset-auto md:start-[calc(var(--app-rail-width,0px)+var(--sidebar-width,208px))] md:top-[10px] md:h-auto md:max-h-[calc(100dvh-20px)] md:w-[min(640px,calc(100vw-var(--app-rail-width,0px)-var(--sidebar-width,208px)-16px))] md:rounded-[14px]"
					>
						<div className="flex h-[60px] shrink-0 items-center gap-0.5 border-b border-line px-2 md:h-11 md:gap-2.5 md:border-0 md:px-2.5 md:pe-3.5 md:ps-2.5">
							<button
								type="button"
								onClick={() => closePalette()}
								aria-label={t("navigation.close")}
								className="grid size-11 shrink-0 place-items-center rounded-[10px] text-fg transition-colors hover:bg-surface-muted md:hidden"
							>
								<ArrowLeft size={20} aria-hidden="true" />
							</button>
							<span className="hidden size-[18px] shrink-0 place-items-center text-fg-secondary md:inline-flex">
								<Search size={18} aria-hidden="true" />
							</span>
							<input
								ref={paletteInputRef}
								type="text"
								role="combobox"
								aria-expanded="true"
								aria-controls="mail-search-body"
								aria-autocomplete="list"
								aria-activedescendant={index >= 0 ? `mail-search-row-${index}` : undefined}
								aria-label={t("search.placeholder")}
								placeholder={t("search.placeholder")}
								value={input}
								onChange={(event) => { setInput(event.target.value); setIndex(-1); }}
								onKeyDown={onInputKeyDown}
								autoComplete="off"
								autoCapitalize="off"
								spellCheck={false}
								className="h-full min-w-0 flex-1 border-0 bg-transparent p-0 pr-1 text-[17px] font-normal tracking-[-0.002em] text-fg outline-none placeholder:text-fg-secondary md:px-0 md:pr-0 md:text-sm"
							/>
							{input && (
								<button
									type="button"
									onClick={() => { setInput(""); setIndex(-1); paletteInputRef.current?.focus(); }}
									aria-label={t("search.clear")}
									className="grid size-11 shrink-0 place-items-center rounded-lg text-fg-secondary transition-colors hover:bg-surface-muted hover:text-fg md:size-8 md:rounded-lg"
								>
									<X size={18} aria-hidden="true" />
								</button>
							)}
							<kbd className="hidden h-[22px] shrink-0 items-center rounded-md bg-field px-1.5 text-[11.5px] font-medium text-fg-secondary opacity-85 md:inline-flex">Esc</kbd>
						</div>

						<div id="mail-search-body" role="listbox" aria-label={t("search.results")} className="min-h-0 flex-1 overflow-y-auto px-2 pb-4 md:pb-2.5">
							{!words ? (
								<>
									<section className="py-1">
										<div className="flex items-center justify-between gap-2.5 px-3 pb-1 pt-3.5 md:pt-2.5">
											<h3 className="m-0 text-[13px] font-medium tracking-normal text-fg-secondary">{t("search.recent")}</h3>
											{recent.length > 0 && (
												<button
													type="button"
													onClick={() => setRecent(clearRecentSearches(userId))}
													className="rounded-md px-1.5 py-1 text-[12.5px] font-medium text-fg-secondary transition-colors hover:bg-surface-muted hover:text-fg"
												>
													{t("search.clearHistory")}
												</button>
											)}
										</div>
										{recent.length === 0 ? (
											<p className="px-3 pb-2.5 pt-2 text-[13.5px] text-fg-secondary">{t("search.noRecent")}</p>
										) : recent.map((term) => (
											<div key={term} className="flex h-[52px] items-center gap-0.5 rounded-lg px-1 transition-colors hover:bg-surface-muted md:h-11">
												<button
													type="button"
													onClick={() => { setInput(term); setIndex(-1); paletteInputRef.current?.focus(); }}
													className="flex h-12 min-w-0 flex-1 items-center gap-3 rounded-[7px] px-2 text-left text-[15px] font-normal text-fg md:h-10 md:text-sm"
												>
													<Clock size={18} className="shrink-0 text-fg-secondary" aria-hidden="true" />
													<span className="min-w-0 flex-1 truncate">{term}</span>
												</button>
												<button
													type="button"
													onClick={() => setRecent(removeRecentSearch(userId, term))}
													aria-label={t("search.removeRecent", { query: term })}
													title={t("common.delete")}
													className="grid size-11 shrink-0 place-items-center rounded-[7px] text-fg-secondary transition-colors hover:bg-surface-muted hover:text-fg md:size-8"
												>
													<X size={15} aria-hidden="true" />
												</button>
											</div>
										))}
									</section>
									<section className="py-1">
										<h3 className="m-0 px-3 pb-1.5 pt-3.5 text-[13px] font-medium tracking-normal text-fg-secondary md:pt-3">{t("search.suggestions")}</h3>
										<div className="flex flex-wrap gap-2 px-3 pb-2.5 pt-1">
											{suggestions.map((suggestion) => (
												<button
													key={suggestion.value}
													type="button"
													onClick={() => { setInput(suggestion.value); setIndex(-1); paletteInputRef.current?.focus(); }}
													className="h-10 rounded-lg bg-field px-3.5 text-sm font-normal tracking-[-0.002em] text-fg transition-colors hover:bg-field-hover md:h-8 md:px-3 md:text-[13px]"
												>
													{suggestion.label}
												</button>
											))}
										</div>
									</section>
								</>
							) : (
								<>
									{results.length > 0 && (
										<>
											<h3 className="m-0 px-3 pb-1.5 pt-4 text-[13px] font-medium tracking-normal text-fg-secondary md:pt-3">{t("search.mails")}</h3>
											{results.map((message, rowIndex) => {
												const sender = message.fromContactName ?? message.fromAddr ?? t("list.unknownSender");
												const selected = index === rowIndex;
												return (
													<button
														key={`mail-${message.id}`}
														id={`mail-search-row-${rowIndex}`}
														type="button"
														role="option"
														aria-selected={selected}
														onMouseEnter={() => setIndex(rowIndex)}
														onClick={() => pick({ type: "mail", message })}
														className={clsx("flex min-h-16 w-full items-center gap-3 rounded-[9px] p-2.5 text-left text-fg transition-colors md:min-h-14", selected ? "bg-accent-selected" : "hover:bg-accent-selected")}
													>
														<SenderAvatar name={sender} email={message.fromAddr} size={32} />
														<span className="flex min-w-0 flex-1 flex-col gap-px">
															<span className="flex min-w-0 items-baseline justify-between gap-2.5">
																<span className="min-w-0 truncate text-sm font-semibold tracking-[-0.004em] text-fg md:text-[13.5px]">{sender}</span>
																<span className="shrink-0 text-xs font-medium tabular-nums text-fg-secondary">
																	{message.scheduledAt ? formatScheduledSendTime(message.scheduledAt, t) : formatMessageListTimestamp(message.createdAt, todayKey)}
																</span>
															</span>
															<span className="truncate text-[14.5px] font-normal text-fg md:text-sm">
																{highlightText(message.subject ?? t("list.noSubject"), tokens)}
															</span>
														</span>
													</button>
												);
											})}
										</>
									)}
									{matchingLabels.length > 0 && (
										<>
											<h3 className="m-0 px-3 pb-1.5 pt-4 text-[13px] font-medium tracking-normal text-fg-secondary md:pt-3">{t("search.labels")}</h3>
											{matchingLabels.map((label, labelIndex) => {
												const rowIndex = results.length + labelIndex;
												const item: PaletteItem = { type: "label", id: label.id, name: label.name, color: label.color };
												const selected = index === rowIndex;
												return (
													<button
														key={`label-${label.id}`}
														id={`mail-search-row-${rowIndex}`}
														type="button"
														role="option"
														aria-selected={selected}
														onMouseEnter={() => setIndex(rowIndex)}
														onClick={() => pick(item)}
														className={clsx("flex min-h-[48px] w-full items-center gap-1.5 rounded-[9px] px-2.5 py-2 text-left text-fg transition-colors md:min-h-[42px]", selected ? "bg-accent-selected" : "hover:bg-accent-selected")}
													>
														<span className="mx-1 inline-block size-2 shrink-0 rounded-full" style={{ backgroundColor: label.color }} aria-hidden="true" />
														<span className="min-w-0 flex-1 truncate text-[15px] font-normal md:text-sm">{highlightText(label.name, tokens)}</span>
														<span className="shrink-0 text-xs font-medium text-fg-secondary">{t("search.labels")}</span>
													</button>
												);
											})}
										</>
									)}
									{matchingCustomFolders.length > 0 && (
										<>
											<h3 className="m-0 px-3 pb-1.5 pt-4 text-[13px] font-medium tracking-normal text-fg-secondary md:pt-3">{t("search.folders")}</h3>
											{matchingCustomFolders.map((folder, folderIndex) => {
												const rowIndex = results.length + matchingLabels.length + folderIndex;
												const selected = index === rowIndex;
												return (
													<button
														key={`custom-folder-${folder.id}`}
														id={`mail-search-row-${rowIndex}`}
														type="button"
														role="option"
														aria-selected={selected}
														onMouseEnter={() => setIndex(rowIndex)}
														onClick={() => pick({ type: "customFolder", id: folder.id, name: folder.name, path: folder.path })}
														className={clsx("flex min-h-[48px] w-full items-center gap-2.5 rounded-[9px] px-2.5 py-2 text-left text-fg transition-colors md:min-h-[42px]", selected ? "bg-accent-selected" : "hover:bg-accent-selected")}
													>
														<span className="grid w-[18px] shrink-0 place-items-center text-fg-secondary"><Folder size={18} style={folder.color ? { color: folder.color } : undefined} aria-hidden="true" /></span>
														<span className="min-w-0 flex-1 truncate text-[15px] font-normal md:text-sm">{highlightText(folder.name, tokens)}</span>
														{folder.parentPath && <span className="min-w-0 max-w-[45%] truncate text-xs text-fg-muted">{highlightText(folder.parentPath, tokens)}</span>}
													</button>
												);
											})}
										</>
									)}
									{matchingFolders.length > 0 && (
										<>
											<h3 className="m-0 px-3 pb-1.5 pt-4 text-[13px] font-medium tracking-normal text-fg-secondary md:pt-3">{t("search.folders")}</h3>
											{matchingFolders.map((folder, folderIndex) => {
												const rowIndex = results.length + matchingLabels.length + matchingCustomFolders.length + folderIndex;
												const FolderIcon = folder.icon;
												const item: PaletteItem = { type: "folder", href: folder.href, name: t(folder.labelKey), icon: folder.icon };
												const selected = index === rowIndex;
												return (
													<button
														key={`folder-${folder.href}`}
														id={`mail-search-row-${rowIndex}`}
														type="button"
														role="option"
														aria-selected={selected}
														onMouseEnter={() => setIndex(rowIndex)}
														onClick={() => pick(item)}
														className={clsx("flex min-h-[48px] w-full items-center gap-3 rounded-[9px] px-2.5 py-2 text-left text-fg transition-colors md:min-h-[42px]", selected ? "bg-accent-selected" : "hover:bg-accent-selected")}
													>
														<span className="grid w-[18px] shrink-0 place-items-center text-fg-secondary"><FolderIcon size={18} aria-hidden="true" /></span>
														<span className="min-w-0 flex-1 truncate text-[15px] font-normal md:text-sm">{highlightText(t(folder.labelKey), tokens)}</span>
														<span className="shrink-0 text-xs font-medium text-fg-secondary">{t("search.folders")}</span>
													</button>
												);
											})}
										</>
									)}
									{!loading && results.length === 0 && matchingLabels.length === 0 && matchingCustomFolders.length === 0 && matchingFolders.length === 0 && (
										<p className="px-3 pb-3.5 pt-4 text-sm text-fg-secondary">{t("search.noResults", { query: words })}</p>
									)}
									{assistantEnabled && onAskAssistant && (
										<>
											{(() => {
												const rowIndex = items.length - 1;
												const selected = index === rowIndex;
												return (
													<button
														id={`mail-search-row-${rowIndex}`}
														type="button"
														role="option"
														aria-selected={selected}
														onMouseEnter={() => setIndex(rowIndex)}
														onClick={() => pick({ type: "assistant", query: words })}
														className={clsx("mt-1.5 flex min-h-[52px] w-full items-center gap-3 rounded-[9px] px-2.5 py-2.5 text-left text-fg transition-colors md:min-h-12", selected ? "bg-accent-selected" : "hover:bg-accent-selected")}
													>
														<span className="inline-flex shrink-0 text-accent"><Sparkles size={18} aria-hidden="true" /></span>
														<span className="min-w-0 flex-1 truncate text-[14.5px] font-normal md:text-sm">
															{t("search.askAssistant", { query: words })}
														</span>
													</button>
												);
											})()}
										</>
									)}
								</>
							)}
						</div>

						<div className="hidden h-10 shrink-0 items-center gap-[18px] px-5 text-xs font-normal text-fg-secondary md:flex" aria-hidden="true">
							<span className="inline-flex items-center gap-0.5"><kbd className="me-0.5 mr-0.5 inline-grid h-5 min-w-[18px] place-items-center rounded-[5px] bg-field px-1.5 text-[11px] font-medium text-fg-secondary">↑</kbd><kbd className="me-0.5 mr-0.5 inline-grid h-5 min-w-[18px] place-items-center rounded-[5px] bg-field px-1.5 text-[11px] font-medium text-fg-secondary">↓</kbd>{t("search.footerSelect")}</span>
							<span className="inline-flex items-center gap-0.5"><kbd className="me-0.5 mr-0.5 inline-grid h-5 min-w-[18px] place-items-center rounded-[5px] bg-field px-1.5 text-[11px] font-medium text-fg-secondary">↵</kbd>{t("search.footerOpen")}</span>
							<span className="inline-flex items-center gap-0.5"><kbd className="me-0.5 mr-0.5 inline-grid h-5 min-w-[18px] place-items-center rounded-[5px] bg-field px-1.5 text-[11px] font-medium text-fg-secondary">Esc</kbd>{t("navigation.close")}</span>
						</div>
					</div>
				</>
			)}
		</>
	);
}
