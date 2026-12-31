"use client";

import { PluginSlot } from "@mailflare/plugin-sdk/host/plugins/plugin-slot";
import Link from "next/link";
import { confirmDestructive, alertDialog } from "@mailflare/plugin-sdk/host/components/ui/confirm-dialog";
import { useRouter } from "next/navigation";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { Archive, Calendar04, ChevronLeft, ChevronRight, Folder, Mail, MailOpen, Paperclip, Search, Star, Trash2, X } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Button } from "@mailflare/plugin-sdk/host/components/ui/button";
import { Checkbox } from "@mailflare/plugin-sdk/host/components/ui/checkbox";
import { Tooltip } from "@mailflare/plugin-sdk/host/components/ui/tooltip";
import { SegmentedControl, ToolbarButton, ToolbarDivider } from "@mailflare/plugin-sdk/host/design-system";
import { useMailSearch } from "@mailflare/plugin-sdk/host/components/mail-search/mail-search-context";
import { useSelectedMailbox } from "@mailflare/plugin-sdk/host/components/mailbox-provider";
import { SELECTED_MAILBOX_STORAGE_KEY } from "@mailflare/plugin-sdk/host/components/mailbox-provider-utils";
import { fetchMessageList, getMessageQueryParams } from "@mailflare/plugin-sdk/host/hooks/utils";
import { usePageLoading } from "@mailflare/plugin-sdk/host/components/page-loading";
import { formatScheduledSendTime } from "@mailflare/plugin-sdk/host/components/messages/scheduled-send-utils";
import { useHasHover, useIsMobile } from "@mailflare/plugin-sdk/host/components/sidebar-mobile-utils";
import { useMessageCounts } from "@mailflare/plugin-sdk/host/hooks/use-message-counts";
import { useMessages } from "../../hooks/use-messages";
import type { BulkMessageAction } from "@mailflare/plugin-sdk/host/app/api/messages/bulk/types";
import type { Message, MessageListFilter } from "@mailflare/plugin-sdk/host/hooks/types";
import { BulkMessageToolbar } from "./bulk-message-toolbar";
import { MessageListRefreshButton } from "./message-list-refresh-button";
import { useMessageListState } from "./message-list-state";
import { MessageListPages } from "./message-list-pages";
import { MessageListSkeleton } from "./message-list-skeleton";
import type { MessageListPageData } from "./message-list-pages-types";
import { getEmptyPageOffset } from "./page-offset";
import { SwipeableRow } from "./swipeable-row";
import { MessageListRowActions } from "./message-list-row-actions";
import { getRowActionMessageIds, getRowDragMessageIds, getRowMessageIds } from "./message-row-ids-utils";
import { dispatchMessageCountsDelta, toggleMessageStar } from "./message-list-row-actions-utils";
import { canLabelMailbox, canManageMailbox } from "@mailflare/plugin-sdk/host/lib/mailboxes/permissions";
import { useMessageNavigation } from "./message-navigation";
import { rememberOpenedUnreadMessage } from "./message-detail-navigation-utils";
import { ReadingLayoutMenu, ReadingLayoutSwitch, useReaderHeaderEnd } from "./reading-layout-menu";
import { useConversationView } from "@mailflare/plugin-sdk/host/components/messages/use-conversation-view";
import { PluginListIndicators } from "../../plugins/list-indicators";
import { useMailboxFolders } from "./use-mailbox-folders";
import { setMessageDragData } from "@mailflare/plugin-sdk/host/lib/messages/drag-utils";
import { endMailDrag, startMailDrag } from "./mail-drag";
import { focusMessageRow, messagePlaceText } from "./organize-actions";
import { MoveToFolderDialog } from "./move-to-folder-dialog";
import { MessageLabelsDialog } from "../labels/message-labels-dialog";
import { useListFilter, withListFilter } from "./use-list-filter";
import { SearchMark } from "../mail-search/search-mark";
import { RowLabels } from "./row-labels";
import { MessageFlagIcons } from "./message-flags";
import { SenderAvatar } from "./sender-avatar";
import { DATE_GROUP_LABEL_KEYS, groupMessageDate, type MessageDateGroupKey } from "./date-groups";
import type { MessageFolderConfig, MessageFolderPageProps, MessageListRowProps, RowMessageAction, SelectedMessage } from "@mailflare/plugin-sdk/host/components/messages/types";
import {
	formatMessageListTimestamp,
	getMessageParty,
	getMessagePreview,
	getUnreadFlipCount,
	isMessageListRowUnread,
	formatEmailPageTitle,
	getMailboxAddress,
	runBulkMessageAction,
	emptyMessageFolder,
} from "@mailflare/plugin-sdk/host/components/messages/utils";
import {
	getEmptyFolderConfirmText,
	getEmptyFolderLabel,
	getPermanentDeleteFolderLabel,
	getPermanentDeleteConfirmText,
	PartialDeleteError,
	supportsPermanentDelete,
} from "@mailflare/plugin-sdk/host/lib/messages/permanent-delete-utils";
import clsx from "clsx";
import { DueFollowUps } from "../follow-ups/due-follow-ups";
import { getUserTimeZone, zonedDateFields } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { moveMessagesToCategory } from "../../lib/promotions/move-client";
import { canMoveCategory, moveTargetFor, showsPromotionChip } from "@mailflare/plugin-sdk/host/lib/promotions/move-utils";
import { hasActivePromotions, mergeUnreadDeltas, negateUnreadDeltas, unreadDeltas, type UnreadDeltas } from "@mailflare/plugin-sdk/host/lib/promotions/ui-utils";
import { isPreviewMode } from "./preview-mode";

const pageSize = 25;

function supportsRowActions(folder: MessageFolderConfig["folder"]): boolean {
	return folder === "inbox" || folder === "promotions" || folder === "snoozed" || folder === "archived" || folder === "spam" || folder === "trash";
}

/** The folder a row's actions and counts use. The page of a label mixes mail from several. */
function rowFolder(config: MessageFolderConfig, message: Message): MessageFolderConfig["folder"] {
	if (!config.labelId) return config.folder;
	return message.inInbox ? "inbox" : "archived";
}

/** Whether the row carries inbound mail. On a label's page its newest message may be the person's own reply. */
function isInboundRow(config: MessageFolderConfig, message: Message): boolean {
	if (config.labelId) return !!message.inboundMessageIds?.length;
	return message.direction === "inbound";
}

/** Whether the action takes the row out of the folder that is on screen. */
function removesMessageFromFolder(config: MessageFolderConfig, action: RowMessageAction): boolean {
	if (action === "trash") return true;
	if (action === "archive") return !config.labelId;
	if (action === "inbox") {
		return config.folder === "archived" || config.folder === "spam" || config.folder === "trash" || !!config.folderId;
	}
	if (action === "delete") return config.folder === "trash" || config.folder === "spam";
	return false;
}

/** Whether the browser is still showing this message in this folder's reader. */
function isCurrentMessageRoute(hrefPrefix: string, messageId: string): boolean {
	if (typeof window === "undefined") return false;
	const pathname = window.location.pathname.replace(/\/+$/, "");
	const prefix = hrefPrefix.replace(/\/+$/, "");
	return pathname === `${prefix}/${encodeURIComponent(messageId)}`;
}

let todayCacheZone = "";
let todayCacheValue = "";
let todayCacheExpiresAt = 0;

function getTodayKey(): string {
	const zone = getUserTimeZone();
	const now = Date.now();
	if (todayCacheZone !== zone || now >= todayCacheExpiresAt) {
		todayCacheZone = zone;
		todayCacheExpiresAt = now + 60_000;
		todayCacheValue = zonedDateFields(new Date(now), zone).toISOString().slice(0, 10);
	}
	return todayCacheValue;
}

function MessageListRowComponent({
	message,
	config,
	selected,
	active = false,
	opening = false,
	compact = false,
	currentAccountName,
	onSelectedChange,
	onMessageAction,
	onOpening,
	onSnoozeChange,
	showCompactRowActions = false,
	dragMessageIds,
	todayKey,
	promotionMode,
	canMovePromotions = false,
	selecting = false,
	filter = "all",
	folderPlace,
	onMoveTo,
	onOpenLabels,
	canManage = true,
	canLabel = true,
}: MessageListRowProps) {
	const { t } = useLanguage();
	const [read, setRead] = useState(message.read);
	const [threadUnread, setThreadUnread] = useState(message.threadUnread);
	const [starred, setStarred] = useState(message.starred);
	// Follow server updates to each flag independently, keeping local optimistic values otherwise.
	const [prevFlags, setPrevFlags] = useState({ read: message.read, threadUnread: message.threadUnread, starred: message.starred });
	if (message.read !== prevFlags.read || message.threadUnread !== prevFlags.threadUnread || message.starred !== prevFlags.starred) {
		setPrevFlags({ read: message.read, threadUnread: message.threadUnread, starred: message.starred });
		if (message.read !== prevFlags.read) setRead(message.read);
		if (message.threadUnread !== prevFlags.threadUnread) setThreadUnread(message.threadUnread);
		if (message.starred !== prevFlags.starred) setStarred(message.starred);
	}
	const rowMessage = useMemo(
		() => ({ ...message, read, starred, threadUnread }),
		[message, read, starred, threadUnread],
	);
	const unread = isMessageListRowUnread(rowMessage);
	const folder = rowFolder(config, message);
	// A full-access mailbox can drag mail onto folders; send_on_behalf can only drop it on labels.
	const draggable = (canManage || canLabel) && config.folder !== "drafts" && config.folder !== "scheduled";
	// The newest message of a label row may be the person's own reply; the sender column still reads as sent mail.
	const party = getMessageParty(rowMessage, message.direction === "outbound" && folder !== "drafts" ? "sent" : folder, currentAccountName, t);
	const preview = getMessagePreview(rowMessage, folder, t);
	const subject = message.subject ?? t("list.noSubject");
	const href = withListFilter(`${config.hrefPrefix}/${message.id}`, filter);
	const navigation = useMessageNavigation(href, rowMessage);
	const longPress = useRef<{ timer: number; x: number; y: number } | null>(null);
	const suppressClick = useRef(false);

	useEffect(() => () => {
		if (longPress.current) window.clearTimeout(longPress.current.timer);
	}, []);

	function cancelLongPress() {
		if (!longPress.current) return;
		window.clearTimeout(longPress.current.timer);
		longPress.current = null;
	}

	function onRowPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
		if (event.pointerType === "mouse" || event.pointerType === "pen") return;
		if (event.pointerType === "touch" && event.isPrimary === false) return;
		cancelLongPress();
		const x = event.clientX;
		const y = event.clientY;
		const timer = window.setTimeout(() => {
			longPress.current = null;
			suppressClick.current = true;
			onSelectedChange(message.id, !selected, false);
			window.setTimeout(() => { suppressClick.current = false; }, 800);
		}, 450);
		longPress.current = { timer, x, y };
	}

	function onRowPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
		const current = longPress.current;
		if (!current) return;
		if (Math.abs(event.clientX - current.x) > 10 || Math.abs(event.clientY - current.y) > 10) cancelLongPress();
	}

	function consumeSuppressedClick(event: MouseEvent) {
		if (!suppressClick.current) return false;
		suppressClick.current = false;
		event.preventDefault();
		event.stopPropagation();
		return true;
	}

	// Which folder counts a read flip on this row moves; see unreadDeltas.
	const rowDeltas = useCallback((flip: number) => unreadDeltas({ folder, folderId: config.folderId, mode: promotionMode, category: message.category }, flip), [folder, config.folderId, promotionMode, message.category]);

	const runRowAction = useCallback(async (action: RowMessageAction) => {
		const previousRead = read;
		const previousThreadUnread = threadUnread;
		const unreadDelta = action !== "read" && action !== "unread"
			? null
			: rowDeltas(getUnreadFlipCount(rowMessage, action === "read") * (action === "read" ? -1 : 1));
		if (action === "read") setRead(true);
		if (action === "unread") setRead(false);
		// Grouped rows derive their unread styling from the thread count, so it must change with the row.
		if (message.threadMessageIds) {
			if (action === "read") setThreadUnread(0);
			if (action === "unread") setThreadUnread(message.threadMessageIds.length);
		}
		if (unreadDelta) dispatchMessageCountsDelta(unreadDelta);
		try {
			await onMessageAction(message.id, action);
		} catch (error) {
			if (action === "read" || action === "unread") {
				setRead(previousRead);
				setThreadUnread(previousThreadUnread);
				if (unreadDelta) dispatchMessageCountsDelta(negateUnreadDeltas(unreadDelta)!);
			}
			throw error;
		}
	}, [message.id, message.threadMessageIds, onMessageAction, read, rowDeltas, rowMessage, threadUnread]);

	const promotionTarget = canMovePromotions ? moveTargetFor(message.category) : undefined;
	const moveToCategory = useCallback(() => {
		if (!promotionTarget) return;
		void moveMessagesToCategory({ messageIds: getRowMessageIds(message), target: promotionTarget, mailboxId: message.mailboxId, senderAddress: message.senderAddress });
	}, [message, promotionTarget]);
	const promotionChip = showsPromotionChip({ folder: config.folder, folderId: config.folderId, mode: promotionMode, category: message.category })
		? <span className="inline-flex shrink-0 items-center rounded-md bg-warning-tint px-1.5 text-[11px] font-medium leading-5 text-warning ring-1 ring-inset ring-warning-line">{t("promotions.chip")}</span>
		: null;

	const swipeable = compact && (config.folder === "inbox" || config.folder === "snoozed") && isInboundRow(config, message);
	const rowUnread = selected || active || opening;
	const rowSurface = rowUnread
		? "[--row-bg:var(--color-accent-selected)]"
		: "[--row-bg:transparent] hover:[--row-bg:var(--color-canvas-hover)] focus-within:[--row-bg:var(--color-canvas-hover)]";
	const showCheck = selected || selecting;
	const rowBase = clsx("group relative rounded-row bg-(--row-bg) transition-colors duration-100", rowSurface, draggable && "cursor-grab active:cursor-grabbing");

	/** Shift-click on a row selects every row back to the last one clicked. */
	function onShiftClick(event: MouseEvent<HTMLAnchorElement>) {
		if (consumeSuppressedClick(event)) return true;
		if (!event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return false;
		event.preventDefault();
		onSelectedChange(message.id, true, true);
		return true;
	}

	/** Stops shift-click from highlighting the text between rows. */
	function onRowMouseDown(event: MouseEvent) {
		if (event.shiftKey) event.preventDefault();
	}

	function onMessageNavigate(event: MouseEvent<HTMLAnchorElement>) {
		if (onShiftClick(event)) return;
		const plainClick = !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
		if (plainClick) onOpening?.(message.id);
		const marksRead = !isPreviewMode();
		if (!read && plainClick && marksRead) {
			rememberOpenedUnreadMessage(message.id);
			const previousThreadUnread = threadUnread;
			setRead(true);
			if (previousThreadUnread !== undefined) setThreadUnread(Math.max(0, previousThreadUnread - 1));
			const openDelta = message.direction === "inbound" ? rowDeltas(-1) : null;
			if (openDelta) dispatchMessageCountsDelta(openDelta);
			void runBulkMessageAction([message.id], "read", false, undefined, { undo: false }).catch(() => {
				setRead(false);
				setThreadUnread(previousThreadUnread);
				if (openDelta) dispatchMessageCountsDelta(negateUnreadDeltas(openDelta)!);
			});
		}
		navigation.onNavigate(event, !read && marksRead);
	}

	function onLinkClick(event: MouseEvent<HTMLAnchorElement>) {
		if (consumeSuppressedClick(event)) return;
		if (config.folder === "drafts") {
			onShiftClick(event);
			return;
		}
		onMessageNavigate(event);
	}

	function onCheckboxChange(checked: boolean, event: { nativeEvent: globalThis.MouseEvent }) {
		onSelectedChange(message.id, checked, event.nativeEvent.shiftKey);
	}

	const checkbox = (wrapperClass: string) => (
		<label
			onClick={(event) => event.stopPropagation()}
			className={clsx(
				"absolute z-20 grid cursor-pointer place-items-center",
				wrapperClass,
				showCheck ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 max-md:pointer-events-auto",
			)}
		>
			<Checkbox
				checked={selected}
				onChange={(event) => onCheckboxChange(event.target.checked, event as unknown as { nativeEvent: globalThis.MouseEvent })}
				className="mail-checkbox"
				aria-label={t("list.selectFrom", { sender: party })}
			/>
		</label>
	);

	const starButton = (extraClass: string, visibleOnMobile = false) => (!canLabel ? null : (
		<button
			type="button"
			aria-label={t("message.star")}
			aria-pressed={starred}
			title={starred ? t("list.starred") : t("list.notStarred")}
			onClick={(event) => {
				event.preventDefault();
				event.stopPropagation();
				void toggleMessageStar(message.id, !starred).then((result) => setStarred(result.starred)).catch(() => alertDialog(t("message.error.star")));
			}}
			className={clsx(
				"z-20 place-items-center rounded-[7px] text-fg-secondary transition-colors hover:bg-surface-muted hover:text-fg",
				starred ? "text-star hover:text-star" : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100",
				visibleOnMobile ? "grid" : "hidden md:grid",
				extraClass,
			)}
		>
			<Star size={16} weight={starred ? "fill" : undefined} className={starred ? "" : "text-fg-secondary"} aria-hidden="true" />
		</button>
	));

	const timeLabel = message.scheduledAt ? formatScheduledSendTime(message.scheduledAt, t) : formatMessageListTimestamp(message.createdAt, todayKey);
	const linkPrefetchProps = config.folder === "drafts" ? {} : {
		onPointerEnter: navigation.prefetch,
		onPointerLeave: navigation.cancelPrefetch,
		onFocus: navigation.prefetch,
		onBlur: navigation.cancelPrefetch,
		onTouchStart: navigation.prefetchNow,
	};
	const ariaLabel = `${party}: ${subject}${unread ? `, ${t("list.unread")}` : ""}`;

	const rowMessageIds = getRowMessageIds(message);
	const rowActions = (compact ? showCompactRowActions : true) && supportsRowActions(folder) && (isInboundRow(config, message) || !!config.labelId || !!config.folderId) && (
		<MessageListRowActions
			message={rowMessage}
			folder={folder}
			folderId={config.folderId}
			onAction={runRowAction}
			compact={compact}
			onSnoozeChange={onSnoozeChange}
			promotionTarget={promotionTarget}
			onPromotionMove={moveToCategory}
			onMoveTo={onMoveTo ? () => onMoveTo(rowMessageIds) : undefined}
			onOpenLabels={onOpenLabels ? () => onOpenLabels(rowMessageIds) : undefined}
		/>
	);

	if (compact) {
		const compactRow = (
			<div
				role={swipeable ? undefined : "listitem"}
				data-message-id={message.id}
				data-message-ids={message.threadMessageIds?.join(" ") ?? message.id}
				tabIndex={-1}
				className={clsx("group relative rounded-row bg-(--row-bg) outline-none transition-colors duration-100", rowSurface, draggable && "cursor-grab active:cursor-grabbing")}
				onMouseDown={onRowMouseDown}
				onPointerDown={onRowPointerDown}
				onPointerMove={onRowPointerMove}
				onPointerUp={cancelLongPress}
				onPointerCancel={cancelLongPress}
				draggable={draggable}
				onDragStart={(event) => {
					if (!draggable) return;
					const ids = dragMessageIds ?? getRowDragMessageIds(message);
					setMessageDragData(event.dataTransfer, { messageIds: ids });
					event.dataTransfer.effectAllowed = "copyMove";
					startMailDrag({ kind: "messages", messageIds: ids });
				}}
				onDragEnd={() => endMailDrag()}
			>
				<Link
					href={href}
					draggable={draggable}
					onClick={onLinkClick}
					{...linkPrefetchProps}
					aria-current={active ? "true" : undefined}
					aria-label={ariaLabel}
					className="absolute inset-0 z-[1] rounded-row outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
				/>
				<div className="pointer-events-none relative z-[2] grid min-h-20 grid-cols-[8px_36px_minmax(0,1fr)] items-start gap-x-2 px-2 py-2.5">
					<span aria-hidden="true" className={clsx("col-start-1 mt-[7px] block size-[7px] justify-self-center rounded-full", unread ? "bg-accent" : "bg-transparent")} />
					<span className="col-start-2 row-start-1 relative size-9">
						<SenderAvatar
							name={party}
							email={message.fromAddr}
							size={36}
							className={clsx("transition-opacity duration-100", showCheck ? "opacity-0" : "group-hover:opacity-0 group-focus-within:opacity-0")}
						/>
						{checkbox("-start-2 -top-2 size-9 max-md:-start-2.5 max-md:-top-2.5 max-md:size-11")}
					</span>
					<div className="col-start-3 row-start-1 flex min-w-0 flex-col">
						<div className="flex h-5 min-w-0 items-center gap-0.5">
							<div className="relative flex h-5 min-w-0 flex-1 items-center gap-0.5">
								<span className={clsx("min-w-0 flex-1 truncate text-sm leading-5 tracking-[-0.003em] text-fg", unread ? "font-semibold" : "font-normal", config.folder === "drafts" && "text-danger")}>
									{unread && <span className="sr-only">{t("list.unread")} </span>}
									{party}
									{(message.threadCount ?? 1) > 1 && <span className="ms-2 text-xs font-normal text-fg-secondary">{message.threadCount}</span>}
									<PluginSlot name="mail.list.note" variant="badge" messageId={message.id} conversationKey={JSON.stringify([message.mailboxId, message.threadId ?? message.id])} count={message.noteCount} />
								</span>
								<span className="flex shrink-0 items-center gap-1 text-fg-secondary">
									<PluginListIndicators plugins={message.plugins} />
									{message.hasInvite && <Calendar04 role="img" aria-label={t("list.hasInvite")} size={14} />}
								</span>
								{rowActions && <div className="pointer-events-none absolute inset-y-0 end-0 z-20 flex items-center">{rowActions}</div>}
							</div>
							<span className="grid h-5 w-6 shrink-0 place-items-center">
								{starred && (
									<span className="inline-flex items-center justify-center text-star md:hidden" aria-hidden="true">
										<Star size={16} weight="fill" />
									</span>
								)}
								{starButton("size-6 rounded-[7px]")}
							</span>
							<span className="min-w-[46px] shrink-0 text-right text-xs font-medium leading-5 tabular-nums whitespace-nowrap text-fg-secondary">{timeLabel}</span>
						</div>
						<span className={clsx("block h-5 truncate text-sm leading-5 tracking-[-0.003em] text-fg", unread ? "font-[550]" : "font-normal")}>
							{subject}
						</span>
						<span className="flex h-5 min-w-0 items-center gap-1.5 text-[13.5px] leading-5 tracking-[-0.002em] text-fg-secondary">
							<span className="min-w-0 flex-1 truncate">{preview}</span>
							<MessageFlagIcons answered={message.answered} forwarded={message.forwarded} className="text-fg-secondary" />
							{message.hasAttachment && (
								<span className="inline-flex shrink-0 items-center text-fg-secondary" title={t("list.attachment")} aria-label={t("list.attachment")} role="img">
									<Paperclip size={14} aria-hidden="true" />
								</span>
							)}
							{promotionChip}
							{folderPlace && (
								<span title={folderPlace} className="inline-flex min-w-0 max-w-[38%] shrink items-center gap-1 text-[12px] text-fg-muted">
									<Folder size={12} className="shrink-0" aria-hidden="true" />
									<span className="truncate">{folderPlace}</span>
								</span>
							)}
							<RowLabels labels={message.labels} className="max-w-[55%] shrink" />
						</span>
					</div>
				</div>
			</div>
		);
		if (!swipeable) return compactRow;
		return (
			<SwipeableRow
				role="listitem"
				startAction={{
					label: read ? t("list.markUnread") : t("list.markRead"),
					icon: read ? Mail : MailOpen,
					className: "bg-primary",
					onTrigger: () => void runRowAction(read ? "unread" : "read").catch(() => undefined),
				}}
				endAction={canManage ? {
					label: t("common.archive"),
					icon: Archive,
					className: "bg-success-accent",
					onTrigger: () => void runRowAction("archive").catch(() => undefined),
				} : undefined}
			>
				{compactRow}
			</SwipeableRow>
		);
	}

	return (
		<div
			role="listitem"
			data-message-id={message.id}
			data-message-ids={message.threadMessageIds?.join(" ") ?? message.id}
			tabIndex={-1}
			className={clsx(rowBase, "h-11 outline-none")}
			onMouseDown={onRowMouseDown}
			onPointerDown={onRowPointerDown}
			onPointerMove={onRowPointerMove}
			onPointerUp={cancelLongPress}
			onPointerCancel={cancelLongPress}
			draggable={draggable}
			onDragStart={(event) => {
				if (!draggable) return;
				const ids = dragMessageIds ?? getRowDragMessageIds(message);
				setMessageDragData(event.dataTransfer, { messageIds: ids });
				event.dataTransfer.effectAllowed = "copyMove";
				startMailDrag({ kind: "messages", messageIds: ids });
			}}
			onDragEnd={() => endMailDrag()}
		>
			<Link
				href={href}
				draggable={draggable}
				onClick={onLinkClick}
				{...linkPrefetchProps}
				aria-current={active ? "true" : undefined}
				aria-label={ariaLabel}
				className="absolute inset-0 z-[1] rounded-row outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
			/>
			<div className="pointer-events-none relative z-[2] grid h-11 grid-cols-[12px_28px_minmax(120px,200px)_minmax(0,1fr)_auto] items-center gap-3 ps-3 pe-2 min-[1080px]:grid-cols-[12px_28px_200px_minmax(0,1fr)_96px_auto]">
				<span aria-hidden="true" className={clsx("col-start-1 block size-[7px] justify-self-center rounded-full", unread ? "bg-accent" : "bg-transparent")} />
				<span className="col-start-2 relative size-7">
					<SenderAvatar
						name={party}
						email={message.fromAddr}
						size={28}
						className={clsx("transition-opacity duration-100", showCheck ? "opacity-0" : "group-hover:opacity-0 group-focus-within:opacity-0")}
					/>
					{checkbox("-start-1 -top-1 size-9")}
				</span>
				<span className={clsx("col-start-3 min-w-0 truncate text-sm tracking-[-0.003em] text-fg", unread ? "font-semibold" : "font-normal", config.folder === "drafts" && "text-danger")}>
					{unread && <span className="sr-only">{t("list.unread")} </span>}
					{party}
					{(message.threadCount ?? 1) > 1 && <span className="ms-2 text-xs font-normal text-fg-secondary">{message.threadCount}</span>}
				</span>
				<div className="relative col-start-4 flex min-w-0 items-baseline gap-2">
					{message.noteCount ? (
						<PluginSlot name="mail.list.note" variant="popover" messageId={message.id} conversationKey={JSON.stringify([message.mailboxId, message.threadId ?? message.id])} count={message.noteCount} preview={message.notePreview} />
					) : null}
					<span className={clsx("max-w-[62%] shrink-0 truncate text-sm tracking-[-0.003em] text-fg", unread ? "font-[550]" : "font-normal")}>{subject}</span>
					<MessageFlagIcons answered={message.answered} forwarded={message.forwarded} className="self-center text-fg-secondary" />
					<span className="min-w-0 flex-1 truncate text-[13.5px] tracking-[-0.002em] text-fg-secondary">{preview}</span>
					{promotionChip}
					{folderPlace && (
						<span title={folderPlace} className="inline-flex min-w-0 max-w-[22%] shrink items-center gap-1 text-[12px] text-fg-muted">
							<Folder size={12} className="shrink-0" aria-hidden="true" />
							<span className="truncate">{folderPlace}</span>
						</span>
					)}
					{rowActions}
				</div>
				<RowLabels labels={message.labels} className="col-start-5 hidden min-w-0 min-[1080px]:flex" />
				<span className="col-start-5 flex items-center justify-end gap-1 min-[1080px]:col-start-6">
					<span className="flex shrink-0 items-center gap-1 text-fg-secondary">
						<PluginListIndicators plugins={message.plugins} />
						{message.hasInvite && <Calendar04 role="img" aria-label={t("list.hasInvite")} size={14} />}
					</span>
					<span className="grid w-5 shrink-0 place-items-center text-fg-secondary">
						{message.hasAttachment && <Paperclip size={15} aria-label={t("list.attachment")} role="img" />}
					</span>
					<span className="grid h-5 w-6 shrink-0 place-items-center">
						{starButton("size-6 rounded-[7px]")}
					</span>
					<span className="min-w-[50px] shrink-0 text-right text-xs font-medium tabular-nums whitespace-nowrap text-fg-secondary">{timeLabel}</span>
				</span>
			</div>
		</div>
	);
}

const MessageListRow = memo(MessageListRowComponent);

export function MessageFolderPage({
	config,
	compact = false,
	selectedMessageId,
}: MessageFolderPageProps) {
	const { t } = useLanguage();
	const title = config.titleKey ? t(config.titleKey) : config.title;
	const { selectedMailbox, isLoading: mailboxesLoading } = useSelectedMailbox();
	const canManage = canManageMailbox(selectedMailbox?.permission);
	const canLabel = canLabelMailbox(selectedMailbox?.permission);
	const { query, setQuery } = useMailSearch();
	const { filter, setFilter } = useListFilter();
	const router = useRouter();
	const isMobile = useIsMobile();
	const hasHover = useHasHover();
	const rowMode = compact || isMobile;
	const compactRowActions = rowMode && hasHover && !isMobile;
	// Row actions can resolve after the reader has moved. Compare against the
	// message that is open now, not the one that was open when the request began.
	const selectedMessageIdRef = useRef(selectedMessageId);
	const listState = useMessageListState();

	useLayoutEffect(() => {
		selectedMessageIdRef.current = selectedMessageId;
	}, [selectedMessageId]);
	const usesSharedListState = listState !== null;
	const [internalOffset, setInternalOffset] = useState(0);
	const [internalSelectedMessages, setInternalSelectedMessages] = useState<SelectedMessage[]>([]);
	const [pendingBulkAction, setPendingBulkAction] = useState(false);
	const [organizeDialog, setOrganizeDialog] = useState<{ kind: "move" | "labels"; messageIds: string[] } | null>(null);
	const organizeReturnIdRef = useRef<string | null>(null);
	const [emptyingFolder, setEmptyingFolder] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const [openingMessageId, setOpeningMessageId] = useState<string | null>(null);
	const openingTimer = useRef<number | null>(null);
	const [conversationView] = useConversationView();
	// In two columns the layout menu sits in the reader's header instead.
	const menuInReader = !!useReaderHeaderEnd();
	// Padded like the reader's header, so the button stays put when the layout changes.
	const showsLayoutMenu = !isMobile && !menuInReader;
	const visibleOpeningMessageId = openingMessageId === selectedMessageId ? null : openingMessageId;
	const todayKey = getTodayKey();

	useEffect(() => () => {
		if (openingTimer.current) window.clearTimeout(openingTimer.current);
	}, []);

	const markMessageOpening = useCallback((messageId: string) => {
		setOpeningMessageId(messageId);
		if (openingTimer.current) window.clearTimeout(openingTimer.current);
		openingTimer.current = window.setTimeout(() => setOpeningMessageId(null), 3000);
	}, []);
	const grouped = conversationView && config.folder !== "drafts";
	const offset = listState?.offset ?? internalOffset;
	const setOffset = listState?.setOffset ?? setInternalOffset;
	const selectedMessages = listState?.selectedMessages ?? internalSelectedMessages;
	const setSelectedMessages = listState?.setSelectedMessages ?? setInternalSelectedMessages;
	// The split view and phones scroll continuously; the full-width desktop list is paged.
	const lazy = compact || isMobile;
	const listFilters = {
		query,
		limit: pageSize,
		offset: lazy ? 0 : offset,
		filter,
		group: grouped ? "thread" as const : undefined,
		labelId: config.labelId,
		anyFolder: !!config.labelId,
	};
	useEffect(() => {
		if (!mailboxesLoading || config.folder !== "inbox" || config.folderId) return;
		const rememberedMailbox = localStorage.getItem(SELECTED_MAILBOX_STORAGE_KEY);
		if (!rememberedMailbox) return;
		const params = getMessageQueryParams(config.folder, rememberedMailbox, {
			query,
			limit: pageSize,
			offset: lazy ? 0 : offset,
			filter,
			group: grouped ? "thread" : undefined,
			labelId: config.labelId,
			anyFolder: !!config.labelId,
		});
		void fetchMessageList(params).catch(() => {});
	}, [config.folder, config.folderId, config.labelId, filter, grouped, lazy, mailboxesLoading, offset, query]);
	// Under the unread filter a row the person opened stays in the list, even after the server reports it read.
	const keepKey = [query, selectedMailbox?.id ?? "", config.folder, config.folderId ?? "", config.labelId ?? "", grouped, filter].join("\u0000");
	const keepKeyRef = useRef(keepKey);
	const keepRef = useRef<Set<string>>(new Set());
	if (keepKeyRef.current !== keepKey) {
		keepKeyRef.current = keepKey;
		keepRef.current = new Set();
	}
	useEffect(() => {
		if (filter === "unread" && selectedMessageId) keepRef.current.add(selectedMessageId);
	}, [filter, selectedMessageId]);
	const { messages: firstPage, isLoading, total, messageTotal, limit, updateMessages: updateFirstPage } = useMessages(config.folder, selectedMailbox?.id, listFilters, !mailboxesLoading, config.folderId, keepRef);
	const listLoading = isLoading;
	/** Where a shift-click range starts: the last row opened or ticked. */
	const rangeAnchorRef = useRef<string | undefined>(selectedMessageId);
	useLayoutEffect(() => {
		if (selectedMessageId) rangeAnchorRef.current = selectedMessageId;
	}, [selectedMessageId]);
	const viewKey = [query, selectedMailbox?.id ?? "", config.folder, config.folderId ?? "", config.labelId ?? "", grouped, filter].join("\u0000");
	const [loadedPages, setLoadedPages] = useState<{ key: string; pages: Record<number, MessageListPageData> }>({ key: viewKey, pages: {} });
	const pages = useMemo(() => lazy && loadedPages.key === viewKey ? loadedPages.pages : {}, [lazy, loadedPages, viewKey]);
	const setPageData = useCallback((index: number, data: MessageListPageData | null) => {
		setLoadedPages((current) => {
			const next = { ...(current.key === viewKey ? current.pages : {}) };
			if (data) next[index] = data;
			else delete next[index];
			return { key: viewKey, pages: next };
		});
	}, [viewKey]);
	const messages = useMemo(() => {
		const later = Object.keys(pages).map(Number).sort((a, b) => a - b).flatMap((index) => pages[index].messages);
		if (later.length === 0) return firstPage;
		// A page boundary can briefly repeat a row while pages refetch.
		return Array.from(new Map([...firstPage, ...later].map((message) => [message.id, message])).values());
	}, [firstPage, pages]);
	const updateMessages = useCallback((updater: (current: Message[]) => Message[]) => {
		updateFirstPage(updater);
		for (const page of Object.values(pages)) page.updateMessages(updater);
	}, [updateFirstPage, pages]);
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
	useEffect(() => {
		if (scrollElement) scrollElement.scrollTop = 0;
	}, [viewKey, scrollElement]);
	const { counts, isLoading: countsLoading } = useMessageCounts(selectedMailbox?.id, !mailboxesLoading);
	const mailboxFolders = useMailboxFolders(selectedMailbox?.id);
	const { mailboxes: accessibleMailboxes } = useSelectedMailbox();
	const getPromotionMode = useCallback((message: Message): "show" | "separate" | undefined => counts.promotionModes?.[message.mailboxId ?? ""], [counts.promotionModes]);
	// Only received mail in Inbox or Promotions moves between them, in mailboxes with Promotions on that the user manages.
	const canMovePromotions = useCallback((message: Message) => (config.folder === "promotions" || (config.folder === "inbox" && !config.folderId)) && canMoveCategory({
		mode: counts.promotionModes?.[message.mailboxId ?? ""],
		permission: accessibleMailboxes.find((mailbox) => mailbox.id === message.mailboxId)?.permission,
		direction: message.direction,
		status: message.status,
	}), [accessibleMailboxes, config.folder, config.folderId, counts.promotionModes]);
	// Promotions with every mailbox off is empty by design; say so and point at the setting.
	const promotionsOff = config.folder === "promotions" && !mailboxesLoading && !countsLoading && !hasActivePromotions(counts.promotionModes);
	usePageLoading(mailboxesLoading || listLoading, true);
	const headerIcons = config.headerIcons ?? [];
	const hasActiveQuery = !!query.trim();
	const hasActiveFilter = filter !== "all";
	const showFolderPlace = hasActiveQuery || !!config.labelId || config.folder === "starred";
	const folderCount = config.labelId
		? counts.labels?.[config.labelId] ?? counts.customFolders[config.labelId]
		: config.folderId
			? counts.customFolders[config.folderId]
			: counts.folders[config.folder];
	const titleTotal = folderCount?.total ?? total;
	const titleUnread = folderCount?.unread ?? 0;
	const mailboxAddress = getMailboxAddress(selectedMailbox);
	const currentAccountName = selectedMailbox?.displayName ?? selectedMailbox?.localPart;
	const selectedIds = useMemo(
		() => selectedMessages.map((message) => message.id),
		[selectedMessages],
	);
	const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
	const hasUnreadSelection = selectedMessages.some((message) => !message.read);
	const allVisibleSelected = messages.length > 0 && messages.every((message) => selectedIdSet.has(message.id));
	// In conversation view a row stands for every message of its thread in this
	// folder, so actions and drags carry all of them.
	const expandSelectedIds = useCallback(
		(ids: string[]) =>
			ids.flatMap((id) => getRowMessageIds(messages.find((message) => message.id === id) ?? { id } as Message)),
		[messages],
	);
	const expandActionIds = useCallback(
		(ids: string[], action: RowMessageAction | BulkMessageAction) =>
			ids.flatMap((id) => {
				const message = messages.find((item) => item.id === id);
				return message ? getRowActionMessageIds(message, action) : [id];
			}),
		[messages],
	);
	const expandDragIds = useCallback(
		(ids: string[]) =>
			ids.flatMap((id) => {
				const message = messages.find((item) => item.id === id);
				return message ? getRowDragMessageIds(message) : [id];
			}),
		[messages],
	);
	const selectedDragIds = useMemo(() => expandDragIds(selectedIds), [expandDragIds, selectedIds]);
	const organizeIds = useCallback(() => {
		const fromSelection = expandSelectedIds(selectedIds);
		if (fromSelection.length > 0) return fromSelection;
		return selectedMessageId ? [selectedMessageId] : [];
	}, [expandSelectedIds, selectedIds, selectedMessageId]);

	useEffect(() => {
		const onShortcut = (event: Event) => {
			const detail = (event as CustomEvent<string>).detail;
			if (detail !== "move" && detail !== "labels") return;
			if (detail === "move" ? !canManage : !canLabel) return;
			const ids = organizeIds();
			if (ids.length === 0) return;
			organizeReturnIdRef.current = ids[0] ?? null;
			setOrganizeDialog({ kind: detail, messageIds: ids });
		};
		window.addEventListener("mailflare:mail-shortcut", onShortcut);
		return () => window.removeEventListener("mailflare:mail-shortcut", onShortcut);
	}, [canLabel, canManage, organizeIds]);

	const openOrganize = useCallback((kind: "move" | "labels", messageIds: string[]) => {
		if (kind === "move" && !canManage) return;
		if (kind === "labels" && !canLabel) return;
		if (messageIds.length > 0) {
			organizeReturnIdRef.current = messageIds[0] ?? null;
			setOrganizeDialog({ kind, messageIds });
		}
	}, [canLabel, canManage]);

	function closeOrganizeDialog() {
		setOrganizeDialog(null);
		const id = organizeReturnIdRef.current;
		organizeReturnIdRef.current = null;
		focusMessageRow(id ?? undefined);
	}

	// A split-layout list keeps this state in MessageSplitLayout, which resets
	// it when the list view changes. Standalone lists (drafts) own it here.
	useEffect(() => {
		if (usesSharedListState) return;
		setOffset(0);
		setSelectedMessages([]);
	}, [usesSharedListState, query, selectedMailbox?.id, config.folder, config.folderId, filter, grouped, setOffset, setSelectedMessages]);

	const previousOffset = useRef(offset);
	useEffect(() => {
		if (previousOffset.current === offset) return;
		previousOffset.current = offset;
		setSelectedMessages([]);
	}, [offset, setSelectedMessages]);

	useEffect(() => {
		const originalTitle = document.title;
		return () => {
			document.title = originalTitle;
		};
	}, []);

	useEffect(() => {
		if (mailboxesLoading) return;
		document.title = formatEmailPageTitle({
			location: title,
			inbox: config.folder === "inbox" && !config.folderId,
			total: titleTotal,
			unread: titleUnread,
			emailAddress: mailboxAddress,
		});
	}, [title, config.folder, config.folderId, mailboxAddress, mailboxesLoading, titleTotal, titleUnread]);

	useEffect(() => {
		if (listLoading) return;
		setSelectedMessages((current) => {
			const remaining = current.filter((item) => messages.some((message) => message.id === item.id));
			return remaining.length === current.length ? current : remaining;
		});
	}, [messages, listLoading, setSelectedMessages]);

	useEffect(() => {
		if (lazy || isLoading || firstPage.length > 0) return;
		const nextOffset = getEmptyPageOffset(offset, total, limit);
		if (nextOffset === null) return;
		setOffset(nextOffset);
	}, [lazy, isLoading, offset, firstPage.length, total, limit, setOffset]);

	const updateSelectedMessage = useCallback((messageId: string, selected: boolean, range?: boolean) => {
		const index = messages.findIndex((item) => item.id === messageId);
		if (index === -1) return;
		const anchor = range ? messages.findIndex((item) => item.id === rangeAnchorRef.current) : -1;
		const rows = anchor === -1 ? [messages[index]] : messages.slice(Math.min(anchor, index), Math.max(anchor, index) + 1);
		rangeAnchorRef.current = messageId;

		setSelectedMessages((current) => {
			const next = new Map(current.map((item) => [item.id, item]));
			for (const message of rows) {
				if (!selected) next.delete(message.id);
				else if (!next.has(message.id)) next.set(message.id, { id: message.id, read: message.read && !(message.threadUnread ?? 0), threadMessageIds: message.threadMessageIds, inboundMessageIds: message.inboundMessageIds });
			}
			return Array.from(next.values());
		});
	}, [messages, setSelectedMessages]);

	const handleMessageAction = useCallback((messageId: string, action: RowMessageAction) => {
		setActionError(null);
		const affectedIds = expandActionIds([messageId], action);
		return runBulkMessageAction(affectedIds, action, action !== "read" && action !== "unread").then(() => {
			const currentSelectedMessageId = selectedMessageIdRef.current;
			if (!currentSelectedMessageId || !removesMessageFromFolder(config, action)) return;
			if (!affectedIds.includes(currentSelectedMessageId)) return;
			if (isCurrentMessageRoute(config.hrefPrefix, currentSelectedMessageId)) router.push(withListFilter(config.hrefPrefix, filter));
		}).catch((error) => {
			setActionError(error instanceof PartialDeleteError ? t("actions.error.deleteSkipped") : t("actions.error.update"));
			throw error;
		});
	}, [config, expandActionIds, filter, router, t]);

	const handleSnoozeChange = useCallback((messageId: string, snoozed: boolean) => {
		const currentSelectedMessageId = selectedMessageIdRef.current;
		if (!currentSelectedMessageId || messageId !== currentSelectedMessageId) return;
		const removesOpenMessage = snoozed
			? config.folder === "inbox" && !config.folderId
			: config.folder === "snoozed";
		if (removesOpenMessage && isCurrentMessageRoute(config.hrefPrefix, currentSelectedMessageId)) router.push(withListFilter(config.hrefPrefix, filter));
	}, [config.folder, config.folderId, config.hrefPrefix, filter, router]);

	function toggleAllVisible(selected: boolean, rows: Message[] = messages) {
		const visibleIds = new Set(rows.map((message) => message.id));
		setSelectedMessages((current) => {
			if (!selected) {
				return current.filter((message) => !visibleIds.has(message.id));
			}

			const next = new Map(current.map((message) => [message.id, message]));
			for (const message of rows) {
				next.set(message.id, { id: message.id, read: message.read && !(message.threadUnread ?? 0), threadMessageIds: message.threadMessageIds, inboundMessageIds: message.inboundMessageIds });
			}
			return Array.from(next.values());
		});
	}

	const permanentDeleteFolder = !config.folderId && supportsPermanentDelete(config.folder) ? config.folder : null;
	async function emptyFolder() {
		if (!permanentDeleteFolder || !selectedMailbox?.id) return;
		if (!await confirmDestructive(getEmptyFolderConfirmText(permanentDeleteFolder, titleTotal, t))) return;
		setEmptyingFolder(true);
		try {
			await emptyMessageFolder(selectedMailbox.id, permanentDeleteFolder);
			setOffset(0);
		} catch (error) {
			console.error(error);
			void alertDialog(t("list.emptyFailed", { folder: getPermanentDeleteFolderLabel(permanentDeleteFolder, t) }));
		} finally {
			setEmptyingFolder(false);
		}
	}

	useEffect(() => {
		if (!actionError) return;
		const timer = setTimeout(() => setActionError(null), 6000);
		return () => clearTimeout(timer);
	}, [actionError]);

	async function runSelectedActionReportingErrors(action: BulkMessageAction, folderId?: string) {
		setActionError(null);
		try {
			await runSelectedAction(action, folderId);
		} catch (error) {
			setActionError(error instanceof PartialDeleteError ? t("actions.error.deleteSkipped") : t("actions.error.update"));
		}
	}

	async function runSelectedAction(action: BulkMessageAction, folderId?: string) {
		if (selectedIds.length === 0) return;
		if (action === "delete") {
			const ids = expandSelectedIds(selectedIds);
			if (!await confirmDestructive(getPermanentDeleteConfirmText(ids.length, t))) return;
		}

		setPendingBulkAction(true);
		const previousReadStates = new Map(messages
			.filter((message) => selectedIdSet.has(message.id))
			.map((message) => [message.id, { read: message.read, threadUnread: message.threadUnread }]));
		const previousSelectedRead = new Map(selectedMessages.map((message) => [message.id, message.read]));
		const readValue = action === "read" ? true : action === "unread" ? false : null;
		const countsDelta = readValue === null
			? null
			: messages
				.filter((message) => selectedIdSet.has(message.id))
				.reduce<UnreadDeltas | null>((total, message) => mergeUnreadDeltas(total, unreadDeltas(
					{ folder: rowFolder(config, message), folderId: config.folderId, mode: getPromotionMode(message), category: message.category },
					getUnreadFlipCount(message, readValue) * (readValue ? -1 : 1),
				)), null);
		if (readValue !== null) {
			updateMessages((current) => current.map((message) =>
				selectedIdSet.has(message.id)
					? { ...message, read: readValue, ...(message.threadMessageIds ? { threadUnread: readValue ? 0 : message.threadMessageIds.length } : {}) }
					: message,
			));
			setSelectedMessages((current) => current.map((message) => ({ ...message, read: readValue })));
			if (countsDelta) dispatchMessageCountsDelta(countsDelta);
		}
		try {
			await runBulkMessageAction(expandActionIds(selectedIds, action), action, true, folderId);
			setSelectedMessages([]);
		} catch (error) {
			if (readValue !== null) {
				// Roll back only the fields this action optimistically changed, and only
				// on the rows it touched; another action must not be clobbered.
				updateMessages((current) => current.map((message) => {
					const previous = previousReadStates.get(message.id);
					if (!previous) return message;
					return {
						...message,
						read: previous.read,
						...(message.threadMessageIds ? { threadUnread: previous.threadUnread } : {}),
					};
				}));
				setSelectedMessages((current) => current.map((message) => {
					const previous = previousSelectedRead.get(message.id);
					return previous === undefined ? message : { ...message, read: previous };
				}));
				if (countsDelta) dispatchMessageCountsDelta(negateUnreadDeltas(countsDelta)!);
			}
			throw error;
		} finally {
			setPendingBulkAction(false);
		}
	}

	const refreshButton = (
		<MessageListRefreshButton
			disabled={mailboxesLoading}
			onError={() => setActionError(t("list.refreshFailed"))}
		/>
	);
	const emptyFolderButton = permanentDeleteFolder && canManage && (
		<Tooltip label={getEmptyFolderLabel(permanentDeleteFolder, t)}>
			<Button
				type="button"
				variant="ghost"
				size="icon"
				aria-label={getEmptyFolderLabel(permanentDeleteFolder, t)}
				disabled={emptyingFolder || isLoading || total === 0}
				onClick={() => void emptyFolder()}
				className="size-8 rounded-lg p-0 text-danger hover:bg-surface-muted hover:text-danger"
			>
				<Trash2 size={17} aria-hidden="true" />
			</Button>
		</Tooltip>
	);
	const headerIconNodes = headerIcons.map((Icon, index) => <Icon key={index} className="h-4 w-4" />);

	const dateHeadings = useMemo(() => {
		if (!rowMode) return null;
		const zone = getUserTimeZone();
		const now = new Date();
		const headings = new Map<string, MessageDateGroupKey>();
		let previous: MessageDateGroupKey | null = null;
		for (const message of messages) {
			const group = groupMessageDate(message.createdAt, now, zone);
			if (group !== previous) headings.set(message.id, group);
			previous = group;
		}
		return headings;
	}, [messages, rowMode]);

	const renderRow = (message: Message) => {
		const row = (
			<MessageListRow
				key={message.id}
				message={message}
				config={config}
				selected={selectedIdSet.has(message.id)}
				active={message.id === selectedMessageId}
				opening={message.id === visibleOpeningMessageId}
				onOpening={(messageId) => { rangeAnchorRef.current = messageId; markMessageOpening(messageId); }}
				compact={rowMode}
				currentAccountName={currentAccountName}
				onSelectedChange={updateSelectedMessage}
				onMessageAction={handleMessageAction}
				onSnoozeChange={handleSnoozeChange}
				showCompactRowActions={compactRowActions}
				dragMessageIds={selectedIdSet.has(message.id) ? selectedDragIds : undefined}
				todayKey={todayKey}
				promotionMode={getPromotionMode(message)}
				canMovePromotions={canMovePromotions(message)}
				selecting={selectedIds.length > 0}
				filter={filter}
				folderPlace={showFolderPlace ? (messagePlaceText(message, mailboxFolders, t) ?? undefined) : undefined}
				onMoveTo={canManage ? (ids) => openOrganize("move", ids) : undefined}
				onOpenLabels={canLabel ? (ids) => openOrganize("labels", ids) : undefined}
				canManage={canManage}
				canLabel={canLabel}
			/>
		);
		if (!rowMode) return row;
		const group = dateHeadings?.get(message.id);
		if (!group) return row;
		return (
			<Fragment key={message.id}>
				<div role="presentation" className="px-3 pb-1 pt-5 text-[13px] font-medium leading-[18px] tracking-normal text-fg-secondary first:pt-1">
					{t(DATE_GROUP_LABEL_KEYS[group])}
				</div>
				{row}
			</Fragment>
		);
	};

	const nonLazyPager = !lazy && (
		<div className="flex items-center gap-1 text-fg-secondary">
			{!(isLoading && messageTotal === 0) && (
				<span className="whitespace-nowrap text-xs text-fg-secondary">
					{messageTotal === 1 ? t("list.totalOne") : t("list.total", { total: messageTotal })}
				</span>
			)}
			<Tooltip label={t("list.previousPage")}>
				<Button
					variant="ghost"
					size="icon"
					className="size-8 rounded-lg p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg"
					disabled={offset === 0 || isLoading}
					onClick={() => setOffset(Math.max(offset - limit, 0))}
					aria-label={t("list.previousPage")}
				>
					<ChevronLeft size={18} />
				</Button>
			</Tooltip>
			<Tooltip label={t("list.nextPage")}>
				<Button
					variant="ghost"
					size="icon"
					className="size-8 rounded-lg p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg"
					disabled={offset + firstPage.length >= total || isLoading}
					onClick={() => setOffset(offset + limit)}
					aria-label={t("list.nextPage")}
				>
					<ChevronRight size={18} />
				</Button>
			</Tooltip>
		</div>
	);

	const organizeDialogs = (
		<>
			<MoveToFolderDialog
				open={organizeDialog?.kind === "move"}
				onOpenChange={(open) => { if (!open) closeOrganizeDialog(); }}
				messageIds={organizeDialog?.messageIds ?? []}
				onDone={() => { setSelectedMessages([]); closeOrganizeDialog(); }}
			/>
			<MessageLabelsDialog
				open={organizeDialog?.kind === "labels"}
				onOpenChange={(open) => { if (!open) closeOrganizeDialog(); }}
				messageIds={organizeDialog?.messageIds ?? []}
			/>
		</>
	);

	const filterOptions = [
		{ value: "all" as const, label: t("filter.all") },
		{ value: "unread" as const, label: t("list.unread") },
		{ value: "starred" as const, label: t("navigation.starred") },
	];
	const filterControl = (
		<SegmentedControl<MessageListFilter>
			label={t("filter.label")}
			value={filter}
			onChange={setFilter}
			options={filterOptions}
		/>
	);
	const filterControlFull = (
		<SegmentedControl<MessageListFilter>
			label={t("filter.label")}
			value={filter}
			onChange={setFilter}
			options={filterOptions}
			fill
		/>
	);

	const displayTitle = hasActiveQuery ? t("search.results") : title;
	const hasSelection = selectedIds.length > 0;
	const showHeader = !isMobile || hasSelection;
	const folderHasMail = (folderCount?.total ?? total) > 0;
	const emptyContent = hasActiveQuery ? (
		<div className="flex flex-1 flex-col items-center justify-center px-7 pb-16 pt-10 text-center">
			<span className="mb-4 grid size-16 shrink-0 place-items-center rounded-full bg-field text-fg-secondary"><Search size={28} aria-hidden="true" /></span>
			<h2 className="mb-1.5 text-base font-semibold tracking-[-0.012em] text-fg">{t("list.emptySearchTitle")}</h2>
			<p className="max-w-[264px] text-[13.5px] leading-normal text-fg-secondary">{t("list.emptySearchText", { query: query.trim() })}</p>
			<button type="button" onClick={() => setQuery("")} className="mt-2.5 rounded-lg px-2.5 py-2 text-[13.5px] font-medium text-accent hover:underline">{t("search.clear")}</button>
		</div>
	) : hasActiveFilter && folderHasMail ? (
		<div className="flex flex-1 flex-col items-center justify-center px-7 pb-16 pt-10 text-center">
			<span className="mb-4 grid size-16 shrink-0 place-items-center rounded-full bg-field text-fg-secondary">
				{filter === "unread" ? <MailOpen size={28} aria-hidden="true" /> : <Star size={28} aria-hidden="true" />}
			</span>
			<h2 className="mb-1.5 text-base font-semibold tracking-[-0.012em] text-fg">{filter === "unread" ? t("list.emptyUnreadTitle") : t("list.emptyStarredTitle")}</h2>
			<p className="max-w-[264px] text-[13.5px] leading-normal text-fg-secondary">{filter === "unread" ? t("list.emptyUnreadText") : t("list.emptyStarredText")}</p>
			<button type="button" onClick={() => setFilter("all")} className="mt-2.5 rounded-lg px-2.5 py-2 text-[13.5px] font-medium text-accent hover:underline">{t("list.showAll")}</button>
		</div>
	) : (
		<div className="flex flex-1 flex-col items-center justify-center px-7 pb-16 pt-10 text-center">
			<span className="mb-4 grid size-16 shrink-0 place-items-center rounded-full bg-field text-fg-secondary">
				<config.icon size={28} style={config.iconColor ? { color: config.iconColor } : undefined} aria-hidden="true" />
			</span>
			<h2 className="mb-1.5 text-base font-semibold tracking-[-0.012em] text-fg">{t("list.emptyTitle")}</h2>
			<p className="max-w-[264px] text-[13.5px] leading-normal text-fg-secondary">{config.emptyTextKey ? t(config.emptyTextKey) : config.emptyText}</p>
			<div className="mt-2.5 flex flex-wrap items-center justify-center gap-2">
				{config.parentId && (
					<Link href={`/folders/${encodeURIComponent(config.parentId)}`} className="rounded-lg px-2.5 py-2 text-[13.5px] font-medium text-accent hover:underline">{config.parentPath}</Link>
				)}
				{config.subfolders?.map((subfolder) => (
					<Link
						key={subfolder.id}
						href={`/folders/${encodeURIComponent(subfolder.id)}`}
						className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-[13.5px] font-medium text-accent hover:underline"
					>
						<Folder size={15} aria-hidden="true" />
						{subfolder.name}
					</Link>
				))}
				{config.hrefPrefix !== "/inbox" && !config.parentId && (
					<Link href="/inbox" className="rounded-lg px-2.5 py-2 text-[13.5px] font-medium text-accent hover:underline">{t("navigation.inbox")}</Link>
				)}
			</div>
		</div>
	);

	return (
		<div className="flex h-full min-h-0 flex-col">
			{showHeader && (
				<div className={clsx("relative z-20 shrink-0", hasSelection ? "flex h-14 items-center border-b border-line px-3 md:px-4" : compact ? "px-4 py-2.5" : "flex h-14 items-center px-4")}>
					{hasSelection ? (
						<div className="flex h-full min-w-0 flex-1 items-center gap-2">
							<Checkbox
								checked={allVisibleSelected}
								disabled={messages.length === 0}
								onChange={(event) => toggleAllVisible(event.target.checked)}
								className="mail-checkbox shrink-0"
								aria-label={t("list.selectAll")}
							/>
							<span className="min-w-0 flex-1 truncate text-[13.5px] font-semibold tracking-[-0.005em] text-fg" aria-live="polite">
								{t("common.selectedCount", { count: selectedIds.length })}
							</span>
							<div className="flex min-w-0 shrink items-center justify-end overflow-x-auto">
								<BulkMessageToolbar
									selectedCount={selectedIds.length}
									hideSelectedCount
									hasUnreadSelection={hasUnreadSelection}
									onAction={runSelectedActionReportingErrors}
									onClearSelection={() => setSelectedMessages([])}
									pending={pendingBulkAction}
									folder={config.folderId ? undefined : config.folder}
									selectedIds={expandSelectedIds(selectedIds)}
									onOpenMove={(ids) => openOrganize("move", ids)}
									onOpenLabels={(ids) => openOrganize("labels", ids)}
								/>
							</div>
							<ToolbarButton label={t("common.clearSelection")} icon={<X size={14} />} onClick={() => setSelectedMessages([])} disabled={pendingBulkAction} className="size-8" />
							{refreshButton}
						</div>
					) : compact ? (
						<div className="flex flex-col gap-2">
							<div className="flex min-h-8 min-w-0 items-center gap-2.5">
								<div className="flex min-w-0 flex-1 items-center gap-2">
									<h1 title={displayTitle} className="m-0 min-w-0 shrink truncate text-base font-semibold tracking-[-0.015em] text-fg">{displayTitle}</h1>
									<SearchMark />
									{!hasActiveQuery && config.parentId && (
										<Link href={`/folders/${encodeURIComponent(config.parentId)}`} aria-label={t("folders.parentFolder", { name: config.parentPath ?? "" })} title={t("folders.parentFolder", { name: config.parentPath ?? "" })} className="grid size-7 shrink-0 place-items-center rounded-lg text-fg-secondary hover:bg-surface-muted hover:text-fg">
											<ChevronLeft size={15} className="rtl:rotate-180" aria-hidden="true" />
										</Link>
									)}
								</div>
								<div className="flex shrink-0 items-center gap-0.5 text-fg-secondary">
									{emptyFolderButton}
									{headerIconNodes}
									{refreshButton}
									<ReadingLayoutSwitch />
									{showsLayoutMenu && <ReadingLayoutMenu />}
								</div>
							</div>
							<div className="flex">{filterControlFull}</div>
						</div>
					) : (
						<div className="flex min-w-0 flex-1 items-center gap-3">
							<div className="flex min-w-0 items-center gap-2">
								<h1 title={displayTitle} className="m-0 truncate text-base font-semibold tracking-[-0.015em] text-fg">{displayTitle}</h1>
								<SearchMark />
								{!hasActiveQuery && config.parentId && (
									<Link href={`/folders/${encodeURIComponent(config.parentId)}`} aria-label={t("folders.parentFolder", { name: config.parentPath ?? "" })} title={t("folders.parentFolder", { name: config.parentPath ?? "" })} className="inline-flex min-w-0 shrink items-center gap-0.5 rounded-lg px-1 py-0.5 text-xs font-medium text-fg-secondary hover:bg-surface-muted hover:text-fg">
										<ChevronLeft size={13} className="rtl:rotate-180" aria-hidden="true" />
										<span className="max-w-28 truncate">{config.parentPath}</span>
									</Link>
								)}
							</div>
							<div className="flex shrink-0 items-center gap-3">
								{filterControl}
							</div>
							<span className="min-w-0 flex-1" />
							<div className="flex shrink-0 items-center gap-1 text-fg-secondary">
								{nonLazyPager}
								{refreshButton}
								<ReadingLayoutSwitch />
								{emptyFolderButton}
								{headerIconNodes}
								{showsLayoutMenu && <ReadingLayoutMenu />}
							</div>
						</div>
					)}
				</div>
			)}

			{actionError && (
				<p role="alert" className="shrink-0 border-b border-line bg-danger-tint px-6 py-2 text-sm font-medium text-danger">{actionError}</p>
			)}

			<div ref={setScrollElement} className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain scrollbar-gutter-stable">
				{config.folder === "inbox" && !config.folderId && !config.labelId && (lazy || offset === 0) && !mailboxesLoading && <DueFollowUps mailboxId={selectedMailbox?.id} />}
				{listLoading && messages.length === 0 ? (
					<MessageListSkeleton compact={rowMode} />
				) : messages.length > 0 ? (
					<div role="list" aria-label={title} className={clsx("flex flex-col px-1 pb-3 max-md:pb-24", !rowMode && "pt-1")}>
						{lazy ? (
							<MessageListPages
								key={viewKey}
								query={{ folder: config.folder, mailboxId: selectedMailbox?.id, folderId: config.folderId, filters: listFilters, enabled: !mailboxesLoading }}
								pageSize={pageSize}
								total={total}
								firstPage={firstPage}
								pages={pages}
								onPageData={setPageData}
								selectedIds={selectedIdSet}
								scrollElement={scrollElement}
								keepRef={keepRef}
								renderRow={renderRow}
							/>
						) : messages.map(renderRow)}
					</div>
				) : promotionsOff ? (
					<p className="px-6 py-4 text-sm text-fg-secondary">
						{t("folder.empty.promotionsOff")}{" "}
						<Link href="?settings=inbox" className="font-medium text-accent underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
							{t("folder.empty.promotionsOffLink")}
						</Link>
					</p>
				) : (
					emptyContent
				)}
			</div>
			{organizeDialogs}
		</div>
	);
}
