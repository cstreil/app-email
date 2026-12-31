"use client";

import Link from "next/link";
import clsx from "clsx";
import { usePathname } from "next/navigation";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { SkipToContent } from "@mailflare/plugin-sdk/host/components/skip-to-content";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { useBranding } from "@mailflare/plugin-sdk/host/components/branding-provider";
import { AuthGuard } from "@mailflare/plugin-sdk/host/components/auth/auth-guard";
import { ComposeProvider, useCompose } from "@mailflare/plugin-sdk/host/components/compose/compose-context";
import { FloatingComposer } from "@mailflare/plugin-sdk/host/components/compose/floating-composer";
import { MailSearchProvider } from "@mailflare/plugin-sdk/host/components/mail-search/mail-search-context";
import { useMailSearch } from "@mailflare/plugin-sdk/host/components/mail-search/mail-search-context";
import { MailboxProvider, useSelectedMailbox } from "@mailflare/plugin-sdk/host/components/mailbox-provider";
import { MailboxSelector } from "@mailflare/plugin-sdk/host/components/mailbox-selector";
import { useAssistantPanel } from "@mailflare/plugin-sdk/host/components/agent/use-assistant-panel";
import { AssistantOpenContext } from "@mailflare/plugin-sdk/host/components/agent/assistant-open-state";
import { ShortcutsProvider } from "@mailflare/plugin-sdk/host/components/shortcuts";
import { SidebarProvider, useSidebar } from "@mailflare/plugin-sdk/host/components/sidebar-state";
import { SidebarAside, MobileMenuButton } from "@mailflare/plugin-sdk/host/components/sidebar-aside";
import { SidebarResizeBoundary } from "@mailflare/plugin-sdk/host/components/sidebar-resize-boundary";
import { RouteTitle } from "@mailflare/plugin-sdk/host/components/route-title";
import { AppToaster } from "@mailflare/plugin-sdk/host/components/app-toaster";
import { SettingsModal } from "@mailflare/plugin-sdk/host/components/settings/settings-modal";
import { SegmentedControl, Tooltip } from "@mailflare/plugin-sdk/host/design-system";
import { Button } from "@mailflare/plugin-sdk/host/components/ui/button";
import { confirmDestructive, alertDialog } from "@mailflare/plugin-sdk/host/components/ui/confirm-dialog";
import { Edit04, Trash2 } from "@mailflare/plugin-sdk/host/components/icons";
import { useMessageCounts } from "@mailflare/plugin-sdk/host/hooks/use-message-counts";
import { useIsSingleColumnViewport } from "@mailflare/plugin-sdk/host/components/sidebar-mobile-utils";
import { emptyMessageFolder } from "@mailflare/plugin-sdk/host/components/messages/utils";
import {
	getEmptyFolderConfirmText,
	getEmptyFolderLabel,
	supportsPermanentDelete,
} from "@mailflare/plugin-sdk/host/lib/messages/permanent-delete-utils";
import type { TranslationKey } from "@mailflare/plugin-sdk/host/lib/i18n/types";
import { DnsSkippedBanner } from "../../system/components/dns-skipped-banner";
import { DashboardNav } from "../../system/components/dashboard-nav";
import { MailSearchInput } from "../../system/components/mail-search/mail-search-input";
import { SearchMark } from "../../system/components/mail-search/search-mark";
import { mailRouteScope, type MailRouteScope } from "../../system/components/mail-search/mail-search-utils";
import { useMailboxFolders, useMailboxLabels } from "../../system/components/messages/use-mailbox-folders";
import { folderPathText } from "@mailflare/plugin-sdk/host/lib/folders/tree";
import { useListFilter, type ListFilter } from "../../system/components/messages/use-list-filter";
import { MessageListRefreshButton } from "../../system/components/messages/message-list-refresh-button";
import { useAppBadge } from "../../system/hooks/use-app-badge";
import { UndoToasts } from "../../system/components/messages/undo-toasts";
import { PromotionToast } from "../../system/components/messages/promotion-toast";
import { RuleDialogHostProvider } from "../../system/components/messages/rule-dialog-host";

const MAIL_LIST_SEGMENTS: Record<string, true> = {
	inbox: true,
	promotions: true,
	starred: true,
	snoozed: true,
	sent: true,
	scheduled: true,
	drafts: true,
	archived: true,
	spam: true,
	trash: true,
};

/** Where the current address sits inside the mail app: a list page, a message page, or another app page in the shell. */
function mailRoutePosition(pathname: string) {
	const [, first = "", second = "", third = ""] = pathname.split("/");
	if (first === "labels" || first === "folders") {
		return { list: !!second, detail: !!second && !!third };
	}
	if (MAIL_LIST_SEGMENTS[first]) return { list: true, detail: !!second };
	return { list: false, detail: false };
}

function MobileTitle({ title }: { title: string }) {
	const { query } = useMailSearch();
	if (query.trim()) {
		return (
			<div className="flex min-w-0 flex-1 items-center px-1">
				<SearchMark compact />
			</div>
		);
	}
	return <p className="flex h-11 min-w-0 flex-1 items-center truncate px-1 text-[17px] font-semibold tracking-[-0.014em] text-fg">{title}</p>;
}

/** Refresh and empty trash/spam on phones, where the list has no header of its own. */
function MobileListActions({ route }: { route: MailRouteScope }) {
	const { t } = useLanguage();
	const { selectedMailbox } = useSelectedMailbox();
	const { counts } = useMessageCounts(selectedMailbox?.id);
	const [emptying, setEmptying] = useState(false);
	const folder = !route.labelId && !route.folderId && supportsPermanentDelete(route.folder)
		? route.folder
		: null;
	const total = folder ? counts.folders[folder]?.total ?? 0 : 0;

	async function empty() {
		if (!folder || !selectedMailbox?.id) return;
		if (!await confirmDestructive(getEmptyFolderConfirmText(folder, total, t))) return;
		setEmptying(true);
		try {
			await emptyMessageFolder(selectedMailbox.id, folder);
		} catch (error) {
			console.error(error);
			void alertDialog(t("list.emptyFailed", { folder: getEmptyFolderLabel(folder, t) }));
		} finally {
			setEmptying(false);
		}
	}

	return (
		<div className="flex shrink-0 items-center gap-0.5 text-fg-secondary">
			<MessageListRefreshButton />
			{folder && (
				<Tooltip label={getEmptyFolderLabel(folder, t)}>
					<Button
						type="button"
						variant="ghost"
						size="icon"
						aria-label={getEmptyFolderLabel(folder, t)}
						disabled={emptying || total === 0}
						onClick={() => void empty()}
						className="size-11 rounded-[10px] p-0 text-danger hover:bg-surface-muted hover:text-danger"
					>
						<Trash2 size={18} aria-hidden="true" />
					</Button>
				</Tooltip>
			)}
		</div>
	);
}

function MailHeader({ filter, assistantEnabled, onAskAssistant, assistantButton, showMobileListActions }: { filter: ListFilter; assistantEnabled: boolean; onAskAssistant: (text: string) => void; assistantButton: React.ReactNode; showMobileListActions: boolean }) {
	const { t } = useLanguage();
	const branding = useBranding();
	const { minimal } = useSidebar();
	const { openComposer } = useCompose();
	const pathname = usePathname();
	const { selectedMailbox } = useSelectedMailbox();
	const folders = useMailboxFolders(selectedMailbox?.id);
	const labels = useMailboxLabels(selectedMailbox?.id);
	const route = useMemo(() => mailRouteScope(pathname), [pathname]);
	const labelName = route.labelId ? labels.find((label) => label.id === route.labelId)?.name : undefined;
	const folderTitle = route.folderId ? folderPathText(folders, route.folderId, " / ") : undefined;
	const mobileTitle = labelName ?? folderTitle ?? t(route.titleKey as TranslationKey);
	return (
		<header className="flex h-14 shrink-0 items-center pe-2 text-sm md:h-16 md:gap-0 md:pe-4">
			<div className={clsx("hidden h-full min-w-0 shrink-0 items-center gap-2 ps-3 md:flex", minimal ? "pe-2" : "md:w-[var(--sidebar-width)]")}>
				<MobileMenuButton showBrand={false} className="size-10 rounded-[10px]" />
				{/* The navigation holds the compose button; while it is closed the header offers one. */}
				{minimal ? (
					<Tooltip label={t("navigation.compose")}>
						<Button type="button" size="icon" aria-label={t("navigation.compose")} onClick={() => openComposer()} className="size-10 rounded-[10px] p-0">
							<Edit04 size={18} aria-hidden="true" />
						</Button>
					</Tooltip>
				) : (
					<Link href="/inbox" aria-label={`${branding.appName} – ${t("navigation.inbox")}`} className="flex h-10 min-w-0 items-center rounded-lg px-1 text-fg">
						<span className="truncate text-[18px] font-semibold tracking-[-0.025em]">{branding.appName}</span>
					</Link>
				)}
			</div>
			<div className="flex h-14 min-w-0 flex-1 items-center md:hidden">
				<MobileMenuButton showBrand={false} className="ms-1 size-11 rounded-[10px]" />
				<MobileTitle title={mobileTitle} />
				{showMobileListActions && <MobileListActions route={route} />}
			</div>
			<MailSearchInput filter={filter} assistantEnabled={assistantEnabled} onAskAssistant={onAskAssistant} />
			<div className="hidden min-w-0 flex-1 md:block" />
			<div className="mail-header-right flex shrink-0 items-center gap-1 md:gap-0">
				<Suspense fallback={null}><SettingsModal /></Suspense>
				{assistantButton}
				<MailboxSelector />
			</div>
		</header>
	);
}

function MailMobileFilter({ filter, setFilter }: { filter: ListFilter; setFilter: (filter: ListFilter) => void }) {
	const { t } = useLanguage();
	return (
		<div className="flex min-h-[52px] shrink-0 items-center gap-2 px-3 pb-2 md:hidden">
			<SegmentedControl
				label={t("filter.label")}
				size="lg"
				fill
				value={filter}
				onChange={setFilter}
				options={[
					{ value: "all", label: t("filter.all") },
					{ value: "unread", label: t("list.unread") },
					{ value: "starred", label: t("navigation.starred") },
				]}
			/>
		</div>
	);
}

function MailShell({ children, nav }: { children: React.ReactNode; nav: React.ReactNode }) {
	const { filter, setFilter } = useListFilter();
	const assistant = useAssistantPanel(undefined, undefined, { flush: true });
	const { minimal, mobile, setForcedMinimal } = useSidebar();
	const pathname = usePathname();
	const narrowViewport = useIsSingleColumnViewport();
	const position = mailRoutePosition(pathname);
	const phoneReaderOpen = narrowViewport && position.detail;
	const autoNav = useRef(false);
	useAppBadge();

	// Opening the assistant collapses the navigation when the reader would get too narrow, and closing restores it
	// only when it was collapsed automatically (a navigation the person collapsed stays collapsed).
	useEffect(() => {
		if (!assistant.visible || mobile) {
			if (autoNav.current) {
				autoNav.current = false;
				setForcedMinimal(false);
			}
			return;
		}
		if (assistant.collapseNav && !minimal && !autoNav.current) {
			autoNav.current = true;
			setForcedMinimal(true);
		} else if (autoNav.current && !assistant.collapseNav) {
			autoNav.current = false;
			setForcedMinimal(false);
		}
	}, [assistant.visible, assistant.collapseNav, minimal, mobile, setForcedMinimal]);

	return (
		<div className="safe-area flex h-dvh flex-col overflow-hidden bg-canvas">
			<SkipToContent />
			<MailHeader
				filter={filter}
				assistantEnabled={!!assistant.enabled}
				onAskAssistant={assistant.openWithPrompt}
				assistantButton={assistant.button}
				showMobileListActions={position.list}
			/>
			{position.list && !phoneReaderOpen && <MailMobileFilter filter={filter} setFilter={setFilter} />}
			<div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
				<SidebarAside>
					{nav}
					<SidebarResizeBoundary />
				</SidebarAside>
				<div className={clsx("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", minimal && "md:ps-2")}>
					{!phoneReaderOpen && <DnsSkippedBanner />}
					<div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden md:pb-4 md:pe-4">
						<AssistantOpenContext.Provider value={assistant.visible}>
							<main
								id="main-content"
								tabIndex={-1}
								className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain focus:outline-none"
								aria-hidden={assistant.covering || undefined}
								inert={assistant.covering || undefined}
							>
								{children}
							</main>
						</AssistantOpenContext.Provider>
						{assistant.panel}
					</div>
				</div>
			</div>
			<FloatingComposer showButton={!assistant.visible && !phoneReaderOpen} />
			<UndoToasts />
			<AppToaster />
			<PromotionToast />
		</div>
	);
}

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
	return (
		<AuthGuard>
			<SidebarProvider mobileOverlay expandedWidth={208} collapsedWidth={0}>
				<MailboxProvider>
					<RuleDialogHostProvider>
						<ComposeProvider>
							<MailSearchProvider>
								<ShortcutsProvider>
									<RouteTitle />
									<MailShell nav={<DashboardNav className="h-full" />}>{children}</MailShell>
								</ShortcutsProvider>
							</MailSearchProvider>
						</ComposeProvider>
					</RuleDialogHostProvider>
				</MailboxProvider>
			</SidebarProvider>
		</AuthGuard>
	);
}
