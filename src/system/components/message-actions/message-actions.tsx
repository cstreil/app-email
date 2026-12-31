"use client";

import { forwardRef, useCallback, useMemo, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { confirmDestructive, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, Tooltip } from "@mailflare/plugin-sdk/host/design-system";
import { usePathname, useRouter } from "next/navigation";
import { Archive, ArchiveRestore, Ban, BellOff, Clock, FileCode2, FolderMove, Inbox, Mail, MailOpen, MoreHorizontal, Note, Route, ShieldAlert, ShieldCheck, Tag, Trash2 } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { useSelectedMailbox } from "@mailflare/plugin-sdk/host/components/mailbox-provider";
import { useMessageCounts } from "@mailflare/plugin-sdk/host/hooks/use-message-counts";
import { moveMessagesToCategory } from "../../lib/promotions/move-client";
import { canMoveCategory, moveLeavesFolder, moveTargetFor, readerFolderOf } from "@mailflare/plugin-sdk/host/lib/promotions/move-utils";
import { useCompose } from "@mailflare/plugin-sdk/host/components/compose/compose-context";
import { MessageSourceDialog } from "../messages/message-source-dialog";
import { useMessageListVisibility } from "../messages/message-list-visibility";
import { useAutoAdvance } from "../messages/message-detail-navigation";
import { useConversationNotes } from "../messages/conversation-notes-slot";
import { MessageSnoozeDialog } from "./message-snooze-dialog";
import { MessageLabelsDialog } from "../labels/message-labels-dialog";
import { MoveToFolderDialog } from "../messages/move-to-folder-dialog";
import { focusMessageRow } from "../messages/organize-actions";
import { useRuleDialogHost } from "../messages/rule-dialog-host";
import { getEmailAddress } from "@mailflare/plugin-sdk/host/lib/email/address";
import { requestUnsubscribe } from "@mailflare/plugin-sdk/host/components/messages/unsubscribe-button-utils";
import { useHotkeys, useShortcuts } from "@mailflare/plugin-sdk/host/components/shortcuts";
import { canLabelMailbox, canManageMailbox } from "@mailflare/plugin-sdk/host/lib/mailboxes/permissions";
import type { BulkMessageAction } from "@mailflare/plugin-sdk/host/app/api/messages/bulk/types";
import type { MessageActionsProps } from "@mailflare/plugin-sdk/host/components/message-actions/types";
import { useReplyActions } from "./use-reply-actions";
import { getPermanentDeleteConfirmText, PartialDeleteError, supportsPermanentDelete } from "@mailflare/plugin-sdk/host/lib/messages/permanent-delete-utils";
import { cn } from "@mailflare/plugin-sdk/host/lib/utils";
import {
	confirmTrashWithoutUnsubscribe,
	blockMessageContact,
	canBlockSenderDomain,
	getBlockErrorKey,
	getSenderDomain,
	createTrashSenderRule,
	getMessageActionRedirect,
	getMessageBackHref,
	getMoveMessageActions,
	openUnsubscribeUrl,
	runSingleMessageAction,
} from "@mailflare/plugin-sdk/host/components/message-actions/utils";

const BAR_BUTTON_CLASS =
	"grid size-9 shrink-0 place-items-center rounded-[9px] text-fg-secondary transition-colors hover:bg-surface-muted hover:text-fg disabled:pointer-events-none disabled:opacity-40 max-md:size-11 max-md:rounded-[10px]";

type BarButtonProps = {
	label: string;
	tooltip?: string;
	children: ReactNode;
	active?: boolean;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children">;

/** A 36 px (44 px on phones) icon button of the reader bar. */
const BarButton = forwardRef<HTMLButtonElement, BarButtonProps>(function BarButton(
	{ label, tooltip, children, active, className, type = "button", ...props },
	ref,
) {
	return (
		<Tooltip label={tooltip ?? label}>
			<button
				ref={ref}
				type={type}
				aria-label={label}
				title={label}
				className={cn(BAR_BUTTON_CLASS, active && "bg-accent-surface text-fg", className)}
				{...props}
			>
				{children}
			</button>
		</Tooltip>
	);
});

export function MessageActions({
	messageId,
	mailboxId,
	senderAddress,
	direction,
	status,
	read,
	unsubscribeUrl,
	subject,
	bodyText,
	ownAddress,
	ownAddresses = [],
	message,
	messageMeta,
	bodyHtml,
	category,
	senderKey,
}: MessageActionsProps) {
	const { t } = useLanguage();
	const router = useRouter();
	const { showNotice } = useCompose();
	const { backHref: listHref } = useMessageListVisibility();
	const { shortcutsEnabled } = useShortcuts();
	const autoAdvance = useAutoAdvance(messageId);
	const notes = useConversationNotes();
	const pathname = usePathname();
	const { selectedMailbox, mailboxes } = useSelectedMailbox();
	const permission = mailboxes.find((mailbox) => mailbox.id === mailboxId)?.permission ?? selectedMailbox?.permission;
	const canManage = canManageMailbox(permission);
	const canLabel = canLabelMailbox(permission);
	const { counts } = useMessageCounts(selectedMailbox?.id);
	const [pendingAction, setPendingAction] = useState<
		BulkMessageAction | "unsubscribe" | "block" | "category" | null
	>(null);
	const [error, setError] = useState<string | null>(null);
	const [sourceOpen, setSourceOpen] = useState(false);
	const [snoozeOpen, setSnoozeOpen] = useState(false);
	const [labelsOpen, setLabelsOpen] = useState(false);
	const [moveOpen, setMoveOpen] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const ruleDialogHost = useRuleDialogHost();

	const runAction = useCallback(async (action: BulkMessageAction, options: { undo?: boolean } = {}) => {
		setPendingAction(action);
		setError(null);
		try {
			await runSingleMessageAction(messageId, action, options);
			const redirect = getMessageActionRedirect(action, listHref);
			if (redirect) router.push(autoAdvance() ?? redirect);
			router.refresh();
		} catch {
			setError(t("actions.error.update"));
		} finally {
			setPendingAction(null);
		}
	}, [messageId, listHref, router, t, autoAdvance]);

	// In Trash and Spam the delete button removes the message for good instead of
	// being a no-op, after the user confirms.
	const canDeleteForever = supportsPermanentDelete(status);
	const deleteForever = useCallback(async () => {
		if (!await confirmDestructive(getPermanentDeleteConfirmText(1, t))) return;
		setPendingAction("delete");
		setError(null);
		try {
			await runSingleMessageAction(messageId, "delete");
			router.push(autoAdvance() ?? getMessageBackHref(direction, status));
			router.refresh();
		} catch (deleteError) {
			setError(deleteError instanceof PartialDeleteError ? t("actions.error.deleteSkipped") : t("actions.error.delete"));
			setPendingAction(null);
		}
	}, [messageId, direction, status, router, t, autoAdvance]);
	const onTrashClick = () => (canDeleteForever ? void deleteForever() : void runAction("trash"));
	const trashLabel = canDeleteForever ? t("common.deleteForever") : t("actions.moveToTrash");

	const { handleReply, pending: replyPending, error: replyError } = useReplyActions({
		messageId, mailboxId, senderAddress, direction, subject, bodyText, bodyHtml, ownAddress, ownAddresses, message, messageMeta,
	});

	const shortcuts = useMemo(
		() => [
			...(canManage ? [
				{
					key: "e",
					label: t("shortcut.archiveMessage"),
					category: "Actions" as const,
					action: () => {
						if (status !== "archived") void runAction("archive");
					},
				},
				{
					key: "y",
					label: t("shortcut.archiveMessage"),
					category: "Actions" as const,
					action: () => {
						if (status !== "archived") void runAction("archive");
					},
				},
				{
					key: "#",
					label: t("shortcut.moveToTrash"),
					category: "Actions" as const,
					action: () => {
						if (status !== "trash") void runAction("trash");
					},
				},
			] : []),
			...(canLabel ? [
				{
					key: "r",
					label: t("shortcut.replyToMessage"),
					category: "Composing" as const,
					action: () => void handleReply("reply"),
				},
			] : []),
			...(canManage ? [
				{
					key: "!",
					label: t("shortcut.reportSpam"),
					category: "Actions" as const,
					action: () => {
						if (status !== "spam" && direction === "inbound") void runAction("spam");
					},
				},
			] : []),
			{
				key: "u",
				label: t("shortcut.backToList"),
				category: "Navigation" as const,
				action: () => router.back(),
			},
		],
		[status, direction, runAction, handleReply, router, t, canLabel, canManage]
	);

	useHotkeys(shortcuts, { enabled: shortcutsEnabled });

	async function onUnsubscribe() {
		setError(null);
		if (unsubscribeUrl) {
			setPendingAction("unsubscribe");
			try {
				const result = await requestUnsubscribe(messageId);
				if (result.method === "link") {
					openUnsubscribeUrl(result.url);
					showNotice(t("actions.unsubscribeLinkOpened"));
				} else if (result.method === "mailto") {
					showNotice(t("actions.unsubscribeEmailSent"));
				} else {
					showNotice(t("actions.unsubscribed"));
				}
			} catch {
				openUnsubscribeUrl(unsubscribeUrl);
			} finally {
				setPendingAction(null);
			}
			return;
		}

		if (!await confirmTrashWithoutUnsubscribe()) return;
		setPendingAction("unsubscribe");
		if (!mailboxId) {
			setError(t("actions.error.trashRule"));
			setPendingAction(null);
			return;
		}

		try {
			await createTrashSenderRule({ mailboxId, senderAddress });
			await runAction("trash", { undo: false });
		} catch {
			setError(t("actions.error.trashRule"));
			setPendingAction(null);
		}
	}

	async function onBlockContact() {
		setError(null);
		if (!mailboxId) {
			setError(t("message.error.block"));
			return;
		}

		setPendingAction("block");
		try {
			await blockMessageContact({ mailboxId, senderAddress });
			await runSingleMessageAction(messageId, "trash", { undo: false });
			router.push(autoAdvance() ?? listHref);
			router.refresh();
		} catch (blockError) {
			setError(blockError instanceof Error ? blockError.message : t("message.error.block"));
		} finally {
			setPendingAction(null);
		}
	}

	async function onBlockDomain() {
		setError(null);
		const domain = getSenderDomain(senderAddress);
		if (!mailboxId || !domain) {
			setError(t("message.error.block"));
			return;
		}
		if (!await confirmDestructive(t("message.blockDomainConfirm", { domain }))) return;

		setPendingAction("block");
		try {
			await blockMessageContact({ mailboxId, senderAddress, scope: "domain" });
			await runSingleMessageAction(messageId, "trash", { undo: false });
			router.push(autoAdvance() ?? listHref);
			router.refresh();
		} catch (blockError) {
			setError(t(getBlockErrorKey(blockError)));
		} finally {
			setPendingAction(null);
		}
	}

	async function onUnsubscribeDeleteAll() {
		setError(null);
		setPendingAction("unsubscribe");
		try {
			const preview = await requestUnsubscribe(messageId, { action: "unsubscribe_and_trash", previewOnly: true });
			const count = "preview" in preview ? preview.preview.count : 0;
			if (!await confirmDestructive(t("actions.unsubscribeDeleteConfirm", { count }))) return;
			const result = await requestUnsubscribe(messageId, { action: "unsubscribe_and_trash" });
			if (result.method === "link") openUnsubscribeUrl(result.url);
			showNotice(t("actions.unsubscribeTrashDone", { count: result.trashedCount ?? 0 }));
			router.refresh();
		} catch {
			setError(t("actions.unsubscribeFailed"));
		} finally {
			setPendingAction(null);
		}
	}

	// "Move to Promotions / Inbox" exists only where Promotions is on and the user has full access; off mailboxes see no change.
	const promotionMode = mailboxId ? counts.promotionModes?.[mailboxId] : undefined;
	const readerFolder = readerFolderOf(pathname);
	const canMoveToCategory = !!mailboxId && readerFolder !== "other" && canMoveCategory({
		mode: promotionMode,
		permission: mailboxes.find((mailbox) => mailbox.id === mailboxId)?.permission,
		direction,
		status,
	});
	const categoryTarget = moveTargetFor(category);
	async function onMoveCategory() {
		setPendingAction("category");
		setError(null);
		try {
			const summary = await moveMessagesToCategory({ messageIds: [messageId], target: categoryTarget, mailboxId, senderAddress: senderKey });
			if (summary.moved === 0) return;
			if (moveLeavesFolder(readerFolder, categoryTarget, promotionMode)) router.push(autoAdvance() ?? listHref);
			router.refresh();
		} finally {
			setPendingAction(null);
		}
	}

	const disabled = pendingAction !== null || replyPending;
	const markAction: BulkMessageAction = read ? "unread" : "read";
	const moveActions = getMoveMessageActions(status, direction);
	const archiveAction = status === "archived"
		? direction === "inbound"
			? { action: "inbox" as const, label: t("common.unarchive"), Icon: ArchiveRestore }
			: null
		: { action: "archive" as const, label: t("common.archive"), Icon: Archive };
	const errorText = error ?? replyError;
	const noteCount = notes?.total ?? 0;

	return (
		<>
			{errorText && (
				<span role="alert" className="hidden max-w-44 truncate text-xs text-danger sm:inline" title={errorText}>
					{errorText}
				</span>
			)}
			{canManage && archiveAction && (
				<BarButton
					label={archiveAction.label}
					tooltip={shortcutsEnabled && archiveAction.action === "archive" ? t("actions.archiveHint") : undefined}
					disabled={disabled}
					onClick={() => void runAction(archiveAction.action)}
				>
					<archiveAction.Icon size={20} />
				</BarButton>
			)}
			{canManage && (
				<BarButton
					label={trashLabel}
					tooltip={shortcutsEnabled && !canDeleteForever ? t("actions.moveToTrashHint") : undefined}
					disabled={disabled}
					onClick={onTrashClick}
				>
					<Trash2 size={20} />
				</BarButton>
			)}
			<BarButton
				label={read ? t("common.markUnread") : t("common.markRead")}
				disabled={disabled}
				onClick={() => void runAction(markAction)}
			>
				{read ? <Mail size={20} /> : <MailOpen size={20} />}
			</BarButton>
			<DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
				<DropdownMenuTrigger asChild>
					<BarButton label={t("common.moreActions")} active={menuOpen} disabled={disabled}>
						<MoreHorizontal size={20} weight="bold" />
					</BarButton>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start" variant="raised" className="w-56 text-fg">
					{canManage && direction === "inbound" && (status === "spam"
						? (
							<DropdownMenuItem icon={<ShieldCheck size={18} />} onSelect={() => void runAction("inbox")}>
								{t("common.notSpam")}
							</DropdownMenuItem>
						)
						: (
							<DropdownMenuItem icon={<ShieldAlert size={18} />} onSelect={() => void runAction("spam")}>
								{t("common.reportSpam")}
							</DropdownMenuItem>
						))}
					{canManage && (
						<DropdownMenuItem icon={<FolderMove size={18} />} onSelect={() => setMoveOpen(true)}>
							{t("common.moveTo")}…
						</DropdownMenuItem>
					)}
					{canLabel && mailboxId && (
						<DropdownMenuItem icon={<Tag size={18} />} onSelect={() => setLabelsOpen(true)}>
							{t("navigation.labels")}
						</DropdownMenuItem>
					)}
					{canManage && mailboxId && direction === "inbound" && (
						<DropdownMenuItem icon={<Route size={18} />} onSelect={() => {
							ruleDialogHost?.openCreateRule({ mailboxId, sender: getEmailAddress(senderAddress) || senderAddress });
						}}>
							{t("rules.create")}
						</DropdownMenuItem>
					)}
					{canManage && direction === "inbound" && status === "received" && (
						<DropdownMenuItem icon={<Clock size={18} />} onSelect={() => setSnoozeOpen(true)}>
							{t("common.snooze")}
						</DropdownMenuItem>
					)}
					{notes && (
						<DropdownMenuItem
							icon={<Note size={18} />}
							onSelect={() => (notes.open ? notes.setOpen(false) : notes.startNote())}
						>
							{noteCount > 0 ? t("note.count", { count: noteCount }) : t("note.add")}
						</DropdownMenuItem>
					)}
					{canManage && canMoveToCategory && (
						<DropdownMenuItem
							icon={categoryTarget === "inbox" ? <Inbox size={18} /> : <Tag size={18} />}
							onSelect={() => void onMoveCategory()}
						>
							{categoryTarget === "inbox" ? t("promotions.move.toInbox") : t("promotions.move.toPromotions")}
						</DropdownMenuItem>
					)}
					{canManage && direction === "inbound" && (
						<>
							<DropdownMenuSeparator />
							<DropdownMenuItem
								icon={<BellOff size={18} />}
								disabled={!unsubscribeUrl && status === "trash"}
								onSelect={() => void onUnsubscribe()}
							>
								{t("actions.unsubscribe")}
							</DropdownMenuItem>
							{unsubscribeUrl && (
								<DropdownMenuItem
									icon={<Ban size={18} />}
									disabled={status === "trash" || status === "spam"}
									onSelect={() => void onUnsubscribeDeleteAll()}
								>
									{t("actions.unsubscribeDeleteAll")}
								</DropdownMenuItem>
							)}
							<DropdownMenuItem icon={<Ban size={18} />} onSelect={() => void onBlockContact()}>
								{t("message.blockContact")}
							</DropdownMenuItem>
							{canBlockSenderDomain(senderAddress) && (
								<DropdownMenuItem icon={<Ban size={18} />} onSelect={() => void onBlockDomain()}>
									{t("message.blockDomain")}
								</DropdownMenuItem>
							)}
						</>
					)}
					<DropdownMenuSeparator />
					<DropdownMenuItem icon={<FileCode2 size={18} />} onSelect={() => setSourceOpen(true)}>
						{t("message.showOriginal")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>

			<MessageSourceDialog messageId={messageId} open={sourceOpen} onOpenChange={(next) => { setSourceOpen(next); if (!next) focusMessageRow(messageId); }} />
			<MessageSnoozeDialog messageId={messageId} open={snoozeOpen} onOpenChange={(next) => { setSnoozeOpen(next); if (!next) focusMessageRow(messageId); }} />
			<MoveToFolderDialog open={moveOpen} onOpenChange={(next) => { setMoveOpen(next); if (!next) focusMessageRow(messageId); }} messageIds={[messageId]} mailboxId={mailboxId ?? undefined} />
			{mailboxId && <MessageLabelsDialog open={labelsOpen} onOpenChange={(next) => { setLabelsOpen(next); if (!next) focusMessageRow(messageId); }} messageIds={[messageId]} mailboxId={mailboxId ?? undefined} />}
		</>
	);
}
