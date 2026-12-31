"use client";

import type { MouseEvent } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, useSyncExternalStore } from "react";
import clsx from "clsx";
import {
  Archive,
  BellOff,
  CalendarClock,
  ChevronDown,
  ChevronUp,
  Clock,
  Edit04,
  FileText,
  Inbox,
  Send,
  ShieldAlert,
  Star,
  Tag,
  Trash2,
  X,
} from "@mailflare/plugin-sdk/host/components/icons";
import { useBranding } from "@mailflare/plugin-sdk/host/components/branding-provider";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { useSelectedMailbox } from "@mailflare/plugin-sdk/host/components/mailbox-provider";
import { useMessageCounts } from "@mailflare/plugin-sdk/host/hooks/use-message-counts";
 import { hasActivePromotions } from "@mailflare/plugin-sdk/host/lib/promotions/ui-utils";
 import { canManageMailbox } from "@mailflare/plugin-sdk/host/lib/mailboxes/permissions";
import { NavItem } from "@mailflare/plugin-sdk/host/components/components-nav";
import type { NavLink } from "@mailflare/plugin-sdk/host/components/components-nav-types";
import type { TranslationKey } from "@mailflare/plugin-sdk/host/lib/i18n/types";
import { ReorderableList } from "./reorderable-list";
import { readStorage, writeStorage } from "@mailflare/plugin-sdk/host/components/reorderable-list-utils";
import { SidebarFooter } from "@mailflare/plugin-sdk/host/components/sidebar-footer";
import { useSidebar } from "@mailflare/plugin-sdk/host/components/sidebar-state";
import { PluginSlot } from "@mailflare/plugin-sdk/host/plugins/plugin-slot";
 import { FolderTree } from "./folders/folder-tree";
 import { LabelsList } from "./labels/labels-list";
 import { useMailboxFolders, useMailboxLabels } from "./messages/use-mailbox-folders";
 import { useMailDrag } from "./messages/mail-drag";
 import { moveMessagesToSystemFolder } from "./dashboard-nav-utils";

const links = [
  { href: "/compose", labelKey: "navigation.compose", icon: Edit04, primary: true },
  { href: "/inbox", labelKey: "navigation.inbox", icon: Inbox, preloadMessages: true },
  { href: "/promotions", labelKey: "navigation.promotions", icon: Tag, preloadMessages: true },
  { href: "/starred", labelKey: "navigation.starred", icon: Star, preloadMessages: true },
  { href: "/snoozed", labelKey: "navigation.snoozed", icon: Clock, preloadMessages: true },
  { href: "/sent", labelKey: "navigation.sent", icon: Send, preloadMessages: true },
  { href: "/scheduled", labelKey: "navigation.scheduled", icon: CalendarClock, preloadMessages: true },
  { href: "/drafts", labelKey: "navigation.drafts", icon: FileText, preloadMessages: true },
  {
    href: "/archived",
    labelKey: "navigation.archived",
    icon: Archive,
    preloadMessages: true,
  },
  { href: "/spam", labelKey: "navigation.spam", icon: ShieldAlert, preloadMessages: true },
  { href: "/trash", labelKey: "navigation.trash", icon: Trash2, preloadMessages: true },
  { href: "/subscriptions", labelKey: "navigation.subscriptions", icon: BellOff },
] satisfies (Omit<NavLink, "label"> & { labelKey: TranslationKey })[];

// Drafts, Archived, Spam, Trash and Subscriptions start tucked under "More...".
const MORE_LINK_HREFS = ["/drafts", "/archived", "/spam", "/trash", "/subscriptions"];
const DROP_TARGET_HREFS: Record<string, true> = { "/inbox": true, "/archived": true, "/spam": true, "/trash": true };
const MORE_OPEN_KEY = "mailflare:nav:more-open";

const subscribeNothing = () => () => {};
const hydratedOnClient = () => true;
const hydratedOnServer = () => false;

function NavToggle({ expanded, onClick, collapsedLabel, expandedLabel }: { expanded: boolean; onClick: () => void; collapsedLabel?: string; expandedLabel?: string }) {
  const { t } = useLanguage();
  const Chevron = expanded ? ChevronUp : ChevronDown;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={expanded}
      className="flex h-9 w-full items-center gap-3 rounded-control px-2.5 text-left text-sm font-normal tracking-[-0.003em] text-fg-secondary transition-colors hover:bg-surface-muted hover:text-fg max-md:h-11"
    >
      <span className="grid size-[18px] shrink-0 place-items-center"><Chevron size={16} /></span>
      <span className="min-w-0 flex-1 truncate">{expanded ? (expandedLabel ?? t("navigation.less")) : (collapsedLabel ?? t("navigation.more"))}</span>
    </button>
  );
}

export function DashboardNav({ className }: { className?: string }) {
  const { t } = useLanguage();
  const branding = useBranding();
  const { toggle, userId } = useSidebar();
  const pathname = usePathname();
  // Storage is read after hydration so the server and first client render agree.
  const hydrated = useSyncExternalStore(subscribeNothing, hydratedOnClient, hydratedOnServer);
  const [moreOpenChoice, setMoreOpen] = useState<boolean | null>(null);
  const moreOpen = moreOpenChoice ?? (hydrated && readStorage(MORE_OPEN_KEY, false));
  const { selectedMailbox, isLoading } = useSelectedMailbox();
  const { counts } = useMessageCounts(selectedMailbox?.id, !isLoading);
  const folders = useMailboxFolders(selectedMailbox?.id);
  const labels = useMailboxLabels(selectedMailbox?.id);
  const drag = useMailDrag();
  const messageDrag = drag?.kind === "messages";
  const canManage = canManageMailbox(selectedMailbox?.permission);
  const promotionsOn = hasActivePromotions(counts.promotionModes);

  function toggleMore() {
    writeStorage(MORE_OPEN_KEY, !moreOpen);
    setMoreOpen(!moreOpen);
  }

  const isActiveHref = (href: string) => pathname === href || pathname.startsWith(`${href}/`);
  const linksWithCounts: NavLink[] = links
    .filter((link) => (link.href !== "/scheduled" || counts.folders.scheduled.total > 0) && (link.href !== "/promotions" || promotionsOn) && (link.href !== "/subscriptions" || promotionsOn))
    .map(({ labelKey, ...rest }): NavLink => {
      const label = t(labelKey);
      const link: NavLink = {
        ...rest,
        label,
        dragActive: !!drag,
        dropAllowed: canManage && messageDrag && !!DROP_TARGET_HREFS[rest.href ?? ""],
        dropHint: messageDrag ? t("folders.dropMove", { name: label }) : undefined,
      };
      if (link.href === "/inbox") {
        return {
          ...link,
          count: counts.folders.inbox.unread,
          ...(canManage ? { onMessageDrop: (messageIds: string[]) => void moveMessagesToSystemFolder(messageIds, "inbox") } : {}),
        };
      }
      if (link.href === "/promotions") return { ...link, count: counts.folders.promotions.unread };
      if (link.href === "/snoozed") return { ...link, count: counts.folders.snoozed.unread };
      if (link.href === "/sent") return { ...link, count: counts.folders.sent.unread };
      if (link.href === "/scheduled") return { ...link, count: counts.folders.scheduled.total };
      if (link.href === "/drafts") return { ...link, count: counts.folders.drafts.unread };
      if (link.href === "/archived") {
        return {
          ...link,
          count: counts.folders.archived.unread,
          ...(canManage ? { onMessageDrop: (messageIds: string[]) => void moveMessagesToSystemFolder(messageIds, "archive") } : {}),
        };
      }
      if (link.href === "/spam") {
        return {
          ...link,
          count: counts.folders.spam.unread,
          ...(canManage ? { onMessageDrop: (messageIds: string[]) => void moveMessagesToSystemFolder(messageIds, "spam") } : {}),
        };
      }
      if (link.href === "/trash") {
        return {
          ...link,
          ...(canManage ? { onMessageDrop: (messageIds: string[]) => void moveMessagesToSystemFolder(messageIds, "trash") } : {}),
        };
      }
      return link;
    });

  const composeLink = linksWithCounts.find((link) => link.href === "/compose");
  const mainLinks = linksWithCounts.filter((link) => link.href !== "/compose" && !MORE_LINK_HREFS.includes(link.href!));
  const moreLinks = linksWithCounts.filter((link) => MORE_LINK_HREFS.includes(link.href!));
  const showAllMoreLinks = moreOpen;

  const normalMenu = (
    <>
      <ReorderableList
        storageKey="mailflare:nav:layout"
        lists={[
          { id: "main", items: mainLinks.map((link) => ({ id: link.href!, node: <NavItem link={link} /> })) },
          {
            id: "more",
            before: <NavToggle expanded={moreOpen} onClick={toggleMore} />,
            visibleIds: (ordered) => showAllMoreLinks ? ordered : ordered.filter((id) => isActiveHref(id)),
            items: moreLinks.map((link) => ({ id: link.href!, node: <NavItem link={link} /> })),
          },
        ]}
      />
      {selectedMailbox && (
        <>
          <FolderTree
            mailboxId={selectedMailbox.id}
            folders={folders}
            counts={counts}
            userId={userId}
          />
          <LabelsList
            mailboxId={selectedMailbox.id}
            labels={labels}
            counts={counts}
          />
        </>
      )}
    </>
  );

  return (
    <nav aria-label={branding.appName} className={clsx("flex h-full min-h-0 flex-col", className)}>
      <div className="flex h-[60px] shrink-0 items-center justify-between px-4 md:hidden">
        <Link href="/inbox" className="flex min-w-0 items-center gap-2 text-fg">
          <img src={branding.iconUrl} height={28} width={28} alt="" className="size-7 shrink-0 object-contain" />
          <span className="truncate text-[18px] font-semibold tracking-[-0.025em]">{branding.appName}</span>
        </Link>
        <button
          type="button"
          onClick={toggle}
          aria-label={t("navigation.close")}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] text-fg-secondary transition-colors hover:bg-surface-muted hover:text-fg"
        >
          <X size={20} />
        </button>
      </div>
      <div className="shrink-0 overflow-y-auto px-3 pt-2 [scrollbar-gutter:stable]">
        {composeLink && <NavItem link={composeLink} />}
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-3 pb-3 pt-2 [scrollbar-gutter:stable]">
        <PluginSlot name="mail.navigation" fallback={normalMenu} normal={normalMenu} />
      </div>
      <div className="shrink-0 pb-3">
        <SidebarFooter />
      </div>
    </nav>
  );
}
