"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ChevronLeft, ChevronRight } from "@mailflare/plugin-sdk/host/components/icons";
import { useHotkeys, useShortcuts } from "@mailflare/plugin-sdk/host/components/shortcuts";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Tooltip } from "@mailflare/plugin-sdk/host/components/ui/tooltip";
import type { TranslationKey } from "@mailflare/plugin-sdk/host/lib/i18n/types";
import { useSelectedMailbox } from "@mailflare/plugin-sdk/host/components/mailbox-provider";
import { useMailSearch } from "@mailflare/plugin-sdk/host/components/mail-search/mail-search-context";
import { authFetch } from "@mailflare/plugin-sdk/host/lib/auth/client";
import { fetchCachedMessageDetail, getCachedMessageDetail } from "@mailflare/plugin-sdk/host/lib/messages/detail-cache";
import { fetchInviteCard, getCachedInviteCard } from "../../lib/calendar/invite-cache";
import { findInviteAttachment } from "@mailflare/plugin-sdk/host/lib/calendar/invite-attachment";
import { FULL_ROUTE_PREFETCH } from "@mailflare/plugin-sdk/host/lib/navigation/prefetch";
import type { CachedMessageDetail } from "@mailflare/plugin-sdk/host/lib/messages/detail-cache-types";
import type { MessageNavigationResponse } from "@mailflare/plugin-sdk/host/app/api/messages/navigation/types";
import type { MessageDetailNavigationContextValue, MessageDetailNavigationProps, MessageDetailNavigationProviderProps, MessageDetailNavigationSnapshot, OpenedUnreadMessages } from "./message-detail-navigation-types";
import { getAutoAdvanceId, getMessageDetailNavigationState, peekOpenedUnreadMessage, takeOpenedUnreadMessage } from "./message-detail-navigation-utils";
import { useAutoAdvanceEnabled } from "@mailflare/plugin-sdk/host/components/messages/use-auto-advance";
import { useReaderHeaderEnd } from "./reading-layout-menu";
import { useConversationView } from "@mailflare/plugin-sdk/host/components/messages/use-conversation-view";

const NavigationContext = createContext<MessageDetailNavigationContextValue | null>(null);

/** Seed the invite cache once the detail is known, or right away when the attachment state is still unknown. */
function warmMessageInvite(messageId: string, detail?: CachedMessageDetail) {
	if (getCachedInviteCard(messageId) !== undefined) return;
	if (!detail?.attachments || !findInviteAttachment(detail.attachments)) return;
	void fetchInviteCard(messageId).catch(() => {});
}

export function MessageDetailNavigationProvider({ children, config, currentMessageId }: MessageDetailNavigationProviderProps) {
	const { selectedMailbox, isLoading: mailboxesLoading } = useSelectedMailbox();
	const [conversationView] = useConversationView();
	const { query: searchQuery } = useMailSearch();
	const searchParams = useSearchParams();
	const filter = searchParams.get("filter") ?? "";
	const q = (searchQuery.trim() || searchParams.get("q") || "").trim();
	const grouped = conversationView && config.folder !== "drafts";
	const mailboxId = selectedMailbox?.id;
	const key = `${config.folder}:${config.folderId ?? ""}:${config.labelId ?? ""}:${mailboxId ?? "all"}:${grouped}:${filter}:${q}`;
	const [snapshot, setSnapshot] = useState<MessageDetailNavigationSnapshot>({ key: "", entries: [] });
	const [openedUnread, setOpenedUnread] = useState<OpenedUnreadMessages>({ key: "", ids: new Set() });
	const recordUnread = useCallback((messageId: string) => {
		setOpenedUnread((current) => {
			const ids = new Set(current.key === key ? current.ids : []);
			ids.add(messageId);
			return { key, ids };
		});
	}, [key]);

	const [dropped, setDropped] = useState<OpenedUnreadMessages>({ key: "", ids: new Set() });
	const dropEntry = useCallback((messageId: string) => {
		setDropped((current) => {
			const ids = new Set(current.key === key ? current.ids : []);
			ids.add(messageId);
			return { key, ids };
		});
	}, [key]);

	useEffect(() => {
		const messageId = takeOpenedUnreadMessage();
		// eslint-disable-next-line react-hooks/set-state-in-effect -- consumes a one-shot sessionStorage handoff, a side effect that cannot run during render.
		if (messageId) recordUnread(messageId);
		// The provider is already mounted when a message is opened beside the empty reader.
	}, [recordUnread, currentMessageId]);

	// The opened unread message stays in the unread-filtered list (the list keeps its row until the filter changes).
	const handoffId = filter === "unread" ? peekOpenedUnreadMessage() : null;
	const keepIds = new Set(openedUnread.key === key ? openedUnread.ids : []);
	if (handoffId) keepIds.add(handoffId);
	const keep = filter === "unread" ? Array.from(keepIds).sort().join(",") : "";

	// Re-anchor if the open message falls outside the loaded window.
	const currentIndex = snapshot.key === key && currentMessageId
		? snapshot.entries.findIndex((entry) => entry.id === currentMessageId)
		: -1;
	const beyondWindow = snapshot.key !== key
		|| (snapshot.entries.length > 0 && currentIndex === -1)
		|| (currentIndex === 0 && snapshot.hasNewer === true)
		|| (currentIndex === snapshot.entries.length - 1 && snapshot.hasOlder === true);
	const requestAnchor = currentMessageId && beyondWindow ? currentMessageId : undefined;

	useEffect(() => {
		if (mailboxesLoading || !requestAnchor) return;
		let cancelled = false;
		const params = new URLSearchParams({ folder: config.folder });
		if (config.folderId) params.set("folderId", config.folderId);
		if (config.labelId) params.set("labelId", config.labelId);
		if (mailboxId) params.set("mailboxId", mailboxId);
		if (grouped) params.set("group", "thread");
		if (filter) params.set("filter", filter);
		if (q) params.set("q", q);
		if (keep) params.set("keep", keep);
		params.set("around", requestAnchor);
		void authFetch(`/api/messages/navigation?${params.toString()}`)
			.then((response) => {
				if (!response.ok) throw new Error("Unable to load message navigation");
				return response.json() as Promise<MessageNavigationResponse>;
			})
			.then((response) => {
				if (cancelled) return;
				const anchorIndex = response.messages.findIndex((entry) => entry.id === requestAnchor);
				const startPosition = response.position !== undefined && anchorIndex >= 0 ? response.position - anchorIndex : 1;
				setSnapshot({ key, entries: response.messages, hasNewer: response.hasNewer, hasOlder: response.hasOlder, startPosition, total: response.total });
			})
			.catch(() => {
				if (!cancelled) setSnapshot({ key, entries: [] });
			});
		return () => { cancelled = true; };
	}, [config.folder, config.folderId, config.labelId, filter, grouped, keep, key, mailboxId, mailboxesLoading, q, requestAnchor]);

	const unreadIds = openedUnread.key === key ? openedUnread.ids : null;
	const droppedIds = dropped.key === key ? dropped.ids : null;
	const entries = snapshot.key === key
		? snapshot.entries
			.filter((entry) => !droppedIds?.has(entry.id))
			.map((entry) => ({ ...entry, unread: entry.unread || !!unreadIds?.has(entry.id) }))
		: [];
	return <NavigationContext.Provider value={{ entries, hrefPrefix: config.hrefPrefix, startPosition: snapshot.key === key ? snapshot.startPosition : undefined, total: snapshot.key === key ? snapshot.total : undefined, recordUnread, dropEntry }}>{children}</NavigationContext.Provider>;
}

/**
 * Call after `messageId` was moved out of the open list. With auto-advance on it
 * returns the next message's href (and hides the moved one from the arrows);
 * otherwise null, so the caller falls back to the list.
 */
export function useAutoAdvance(messageId: string): () => string | null {
	const context = useContext(NavigationContext);
	const [enabled] = useAutoAdvanceEnabled();
	const searchParams = useSearchParams();
	const queryString = searchParams.toString();
	return useCallback(() => {
		if (!enabled || !context) return null;
		const targetId = getAutoAdvanceId(context.entries, messageId);
		if (!targetId) return null;
		context.dropEntry(messageId);
		return `${context.hrefPrefix}/${targetId}${queryString ? `?${queryString}` : ""}`;
	}, [context, enabled, messageId, queryString]);
}

export function MessageDetailNavigation({ messageId, unread }: MessageDetailNavigationProps) {
	const { t } = useLanguage();
	const headerEnd = useReaderHeaderEnd();
	const searchParams = useSearchParams();
	const queryString = searchParams.toString();
	const context = useContext(NavigationContext);
	const recordUnread = context?.recordUnread;
	const router = useRouter();
	useEffect(() => {
		if (unread) recordUnread?.(messageId);
	}, [recordUnread, messageId, unread]);

	const navigation = context
		? getMessageDetailNavigationState(context.entries, messageId, { startPosition: context.startPosition, total: context.total })
		: null;
	const previousId = navigation?.previousId ?? null;
	const nextId = navigation?.nextId ?? null;
	const unreadOrder = navigation?.unreadOrder ?? 0;
	const totalUnread = navigation?.totalUnread ?? 0;
	const position = navigation?.position ?? 0;
	const total = navigation?.total ?? 0;
	const positionKey = "message.nav.position" as TranslationKey;
	const positionText = position > 0 ? t(positionKey, { position, total }) : "";
	const positionLabel = positionText === positionKey ? `${position} / ${total}` : positionText;
	const unreadLabel = totalUnread > 0 && unreadOrder > 0 ? t("message.nav.unreadPosition", { position: unreadOrder, total: totalUnread }) : undefined;
	const { shortcutsEnabled } = useShortcuts();
	const stepTo = useCallback((id: string | null) => {
		if (!id || !context) return;
		window.history.pushState(null, "", `${context.hrefPrefix}/${id}${queryString ? `?${queryString}` : ""}`);
	}, [context, queryString]);
	useHotkeys([
		{ key: "j", label: t("message.nav.older"), category: "Navigation", action: () => stepTo(nextId) },
		{ key: "k", label: t("message.nav.newer"), category: "Navigation", action: () => stepTo(previousId) },
	], { enabled: shortcutsEnabled });

	useEffect(() => {
		if (!previousId && !nextId) return;
		const warm = (id: string | null) => {
			if (!id) return;
			const cached = getCachedMessageDetail(id);
			if (cached?.body) {
				warmMessageInvite(id, cached);
				return;
			}
			void fetchCachedMessageDetail(id, true)
				.then((detail) => warmMessageInvite(id, detail))
				.catch(() => {});
		};
		const run = () => {
			warm(previousId);
			warm(nextId);
		};
		if ("requestIdleCallback" in window) {
			const id = window.requestIdleCallback(run, { timeout: 1000 });
			return () => window.cancelIdleCallback(id);
		}
		const timer = setTimeout(run, 250);
		return () => clearTimeout(timer);
	}, [nextId, previousId]);

	if (!context) return null;
	const hrefPrefix = context.hrefPrefix;
	const messageHref = (id: string) => `${hrefPrefix}/${id}${queryString ? `?${queryString}` : ""}`;

	function prefetchMessage(id: string | null, immediateInvite = false) {
		if (!id) return;
		router.prefetch(messageHref(id), FULL_ROUTE_PREFETCH);
		const cached = getCachedMessageDetail(id);
		if (immediateInvite) warmMessageInvite(id, cached);
		if (cached?.body) {
			warmMessageInvite(id, cached);
			return;
		}
		void fetchCachedMessageDetail(id, true)
			.then((detail) => warmMessageInvite(id, detail))
			.catch(() => {});
	}

	const barButtonClass = "grid size-9 shrink-0 place-items-center rounded-[9px] text-fg-secondary transition-colors hover:bg-surface-muted hover:text-fg disabled:pointer-events-none disabled:opacity-35 max-md:size-11 max-md:rounded-[10px]";
	return (
		<div className="flex shrink-0 items-center gap-0.5">
			{position > 0 && (
				<span
					className="whitespace-nowrap px-2 text-xs font-medium tabular-nums text-fg-muted max-lg:hidden"
					title={unreadLabel}
					aria-live="polite"
				>
					{positionText === positionKey ? <span dir="ltr">{positionLabel}</span> : positionLabel}
					{unreadLabel && <span className="sr-only"> · {unreadLabel}</span>}
				</span>
			)}
			<Tooltip label={t("message.nav.newer")}>
				<button
					type="button"
					className={barButtonClass}
					aria-label={t("message.nav.newer")}
					disabled={!previousId}
					onPointerEnter={() => prefetchMessage(previousId)}
					onFocus={() => prefetchMessage(previousId)}
					onTouchStart={() => prefetchMessage(previousId, true)}
					onClick={() => {
						prefetchMessage(previousId, true);
						if (previousId) window.history.pushState(null, "", messageHref(previousId));
					}}
				>
					<ChevronLeft size={20} />
				</button>
			</Tooltip>
			<Tooltip label={t("message.nav.older")}>
				<button
					type="button"
					className={barButtonClass}
					aria-label={t("message.nav.older")}
					disabled={!nextId}
					onPointerEnter={() => prefetchMessage(nextId)}
					onFocus={() => prefetchMessage(nextId)}
					onTouchStart={() => prefetchMessage(nextId, true)}
					onClick={() => {
						prefetchMessage(nextId, true);
						if (nextId) window.history.pushState(null, "", messageHref(nextId));
					}}
				>
					<ChevronRight size={20} />
				</button>
			</Tooltip>
			{headerEnd}
		</div>
	);
}
