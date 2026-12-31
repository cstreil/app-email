"use client";

import { createElement, useState } from "react";
import { Ban, FileCode2, FolderMove, Forward, Mail, MailOpen, MoreHorizontal, Note, Reply, ReplyAll, Route, Star } from "@mailflare/plugin-sdk/host/components/icons";
import { useCompose } from "@mailflare/plugin-sdk/host/components/compose/compose-context";
import { MessageSourceDialog } from "./message-source-dialog";
import { getOwnAddressForMessage } from "../../lib/email/reader/utils";
import { getEmailAddress } from "@mailflare/plugin-sdk/host/lib/email/address";
import { useRuleDialogHost } from "./rule-dialog-host";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { useSelectedMailbox } from "@mailflare/plugin-sdk/host/components/mailbox-provider";
import { canLabelMailbox, canManageMailbox } from "@mailflare/plugin-sdk/host/lib/mailboxes/permissions";
import { confirmDestructive, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger, Tooltip } from "@mailflare/plugin-sdk/host/design-system";
import {
	blockMessageContact,
	prepareForwardDraft,
	prepareReplyDraft,
	getMoveMessageActions,
	getReplyRecipients,
	canBlockSenderDomain,
	getBlockErrorKey,
	getSenderDomain,
	getReplyThreading,
	hasAdditionalRecipients,
	runSingleMessageAction,
} from "@mailflare/plugin-sdk/host/components/message-actions/utils";
import { toggleMessageStar } from "./message-list-row-actions-utils";
import { useConversationNotes } from "./conversation-notes-slot";
import type { ThreadMessageActionsProps } from "./thread-message-actions-types";
import type { ReplyMode } from "@mailflare/plugin-sdk/host/components/message-actions/types";
import { cn } from "@mailflare/plugin-sdk/host/lib/utils";

const ACTION_BUTTON = "grid size-8 shrink-0 place-items-center rounded-lg text-fg-muted transition-colors hover:bg-field-hover hover:text-fg disabled:pointer-events-none disabled:opacity-40";

export function ThreadMessageActions({
	message,
	mailboxId,
	ownAddress,
	ownAddresses = [],
	starOnly = false,
}: ThreadMessageActionsProps) {
	const { t } = useLanguage();
	const { selectedMailbox, mailboxes } = useSelectedMailbox();
	const permission = mailboxes.find((mailbox) => mailbox.id === mailboxId)?.permission ?? selectedMailbox?.permission;
	const canManage = canManageMailbox(permission);
	const canLabel = canLabelMailbox(permission);
	const { openPreparedDraft } = useCompose();
	const notes = useConversationNotes();
	const noteCount = notes?.countFor(message.id) ?? 0;
	const [starred, setStarred] = useState(message.starred);
	const [sourceOpen, setSourceOpen] = useState(false);
	const [pending, setPending] = useState(false);
	const ruleDialogHost = useRuleDialogHost();
	const [error, setError] = useState<string | null>(null);
	const canReplyAll = hasAdditionalRecipients(message, ownAddresses);
	const moveActions = getMoveMessageActions(message.status, message.direction);
	const replyFromAddress = ownAddresses.length > 0
		? getOwnAddressForMessage(message, ownAddresses)
		: ownAddress;

	const [prevStarred, setPrevStarred] = useState(message.starred);
	if (message.starred !== prevStarred) {
		setPrevStarred(message.starred);
		setStarred(message.starred);
	}

	async function onToggleStar() {
		setPending(true);
		setError(null);
		try {
			setStarred((await toggleMessageStar(message.id, !starred)).starred);
		} catch (nextError) {
			setError(nextError instanceof Error ? nextError.message : t("message.error.star"));
		} finally {
			setPending(false);
		}
	}

	function onReply(mode: ReplyMode) {
		setError(null);
		try {
			const prepared = prepareReplyDraft({
				messageId: message.id,
				mailboxId,
				senderAddress: message.fromAddr,
				ownAddress: replyFromAddress,
				subject: message.subject,
				bodyText: message.textBody,
				bodyHtml: message.htmlBody,
				sentAt: message.createdAt,
				recipients: getReplyRecipients(message, ownAddresses, mode),
				threading: getReplyThreading(message),
			});
			setPending(true);
			void prepared.created.catch(() => {}).finally(() => setPending(false));
			openPreparedDraft(prepared);
		} catch (nextError) {
			setError(nextError instanceof Error ? nextError.message : t("message.error.reply"));
		}
	}

	function onForward() {
		setError(null);
		try {
			const prepared = prepareForwardDraft({
				mailboxId,
				ownAddress: replyFromAddress,
				message,
				bodyText: message.textBody,
				bodyHtml: message.htmlBody,
			});
			setPending(true);
			void prepared.created.catch(() => {}).finally(() => setPending(false));
			openPreparedDraft(prepared);
		} catch (nextError) {
			setError(nextError instanceof Error ? nextError.message : t("message.error.forward"));
		}
	}

	async function onMessageAction(action: Parameters<typeof runSingleMessageAction>[1]) {
		setPending(true);
		setError(null);
		try {
			await runSingleMessageAction(message.id, action);
		} catch (nextError) {
			setError(nextError instanceof Error ? nextError.message : t("message.error.update"));
		} finally {
			setPending(false);
		}
	}

	async function onBlock() {
		if (!mailboxId) return;
		setPending(true);
		setError(null);
		try {
			await blockMessageContact({ mailboxId, senderAddress: message.fromAddr });
			await runSingleMessageAction(message.id, "trash", { undo: false });
		} catch (nextError) {
			setError(nextError instanceof Error ? nextError.message : t("message.error.block"));
		} finally {
			setPending(false);
		}
	}

	async function onBlockDomain() {
		const domain = getSenderDomain(message.fromAddr);
		if (!mailboxId || !domain) return;
		if (!await confirmDestructive(t("message.blockDomainConfirm", { domain }))) return;
		setPending(true);
		setError(null);
		try {
			await blockMessageContact({ mailboxId, senderAddress: message.fromAddr, scope: "domain" });
			await runSingleMessageAction(message.id, "trash", { undo: false });
		} catch (nextError) {
			setError(t(getBlockErrorKey(nextError)));
		} finally {
			setPending(false);
		}
	}

	return (
		<div role="group" aria-label={t("toolbar.messageActions")} className="flex shrink-0 items-center gap-0.5">
			{error && <span role="alert" className="me-1 hidden max-w-32 truncate text-xs text-danger sm:inline" title={error}>{error}</span>}
			{notes && noteCount > 0 && (
				<Tooltip label={t("note.count", { count: noteCount })}>
					<button
						type="button"
						aria-label={t("note.count", { count: noteCount })}
						onClick={() => notes.setOpen(true)}
						className={cn(ACTION_BUTTON, "w-auto gap-1 px-1.5")}
					>
						<Note size={16} />
						<span className="text-xs font-medium tabular-nums">{noteCount}</span>
					</button>
				</Tooltip>
			)}
			{canLabel && (
				<Tooltip label={starred ? t("message.removeStar") : t("message.star")}>
					<button
						type="button"
						aria-label={starred ? t("message.removeStar") : t("message.star")}
						aria-pressed={starred}
						disabled={pending}
						onClick={() => void onToggleStar()}
						className={cn(ACTION_BUTTON, starred && "text-star hover:text-star")}
					>
						<Star size={18} weight={starred ? "fill" : undefined} />
					</button>
				</Tooltip>
			)}
			{!starOnly && (
				<>
					{canLabel && (
						<Tooltip label={t("message.reply")}>
							<button
								type="button"
								aria-label={t("message.reply")}
								disabled={pending}
								onClick={() => void onReply("reply")}
								className={ACTION_BUTTON}
							>
								<Reply size={18} />
							</button>
						</Tooltip>
					)}
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<button
								type="button"
								aria-label={t("common.moreActions")}
								title={t("common.moreActions")}
								disabled={pending}
								className={cn(ACTION_BUTTON, "data-[state=open]:bg-field-hover data-[state=open]:text-fg")}
							>
								<MoreHorizontal size={18} weight="bold" />
							</button>
						</DropdownMenuTrigger>
						<DropdownMenuContent variant="raised" align="end" className="w-56 text-fg">
							{canLabel && canReplyAll && (
								<DropdownMenuItem icon={<ReplyAll size={16} />} onSelect={() => onReply("replyAll")}>
									{t("message.replyAll")}
								</DropdownMenuItem>
							)}
							{canLabel && (
								<DropdownMenuItem icon={<Forward size={16} />} onSelect={onForward}>
									{t("message.forward")}
								</DropdownMenuItem>
							)}
							<DropdownMenuItem icon={<FileCode2 size={16} />} onSelect={() => setSourceOpen(true)}>
								{t("message.showOriginal")}
							</DropdownMenuItem>
							{notes && (
								<DropdownMenuItem icon={<Note size={16} />} onSelect={() => notes.startNote(message.id)}>
									{t("note.add")}
								</DropdownMenuItem>
							)}
							<DropdownMenuSeparator />
							<DropdownMenuItem
								icon={message.read ? <Mail size={16} /> : <MailOpen size={16} />}
								onSelect={() => void onMessageAction(message.read ? "unread" : "read")}
							>
								{message.read ? t("common.markUnread") : t("common.markRead")}
							</DropdownMenuItem>
							{canManage && moveActions.length > 0 && (
								<DropdownMenuSub>
									<DropdownMenuSubTrigger icon={<FolderMove size={16} />}>{t("common.moveTo")}</DropdownMenuSubTrigger>
									<DropdownMenuSubContent variant="raised" className="w-56 text-fg">
										{moveActions.map((item) => (
											<DropdownMenuItem
												key={item.action}
												icon={createElement(item.icon, { size: 16 })}
												onSelect={() => void onMessageAction(item.action)}
											>
												{t(item.labelKey)}
											</DropdownMenuItem>
										))}
									</DropdownMenuSubContent>
								</DropdownMenuSub>
							)}
							{canManage && message.direction === "inbound" && mailboxId && (
								<DropdownMenuItem icon={<Route size={16} />} onSelect={() => {
									ruleDialogHost?.openCreateRule({ mailboxId, sender: getEmailAddress(message.fromAddr) || message.fromAddr });
								}}>
									{t("rules.create")}
								</DropdownMenuItem>
							)}
							{canManage && message.direction === "inbound" && mailboxId && (
								<>
									<DropdownMenuSeparator />
									<DropdownMenuItem icon={<Ban size={16} />} onSelect={() => void onBlock()}>
										{t("message.blockContact")}
									</DropdownMenuItem>
									{canBlockSenderDomain(message.fromAddr) && (
										<DropdownMenuItem icon={<Ban size={16} />} onSelect={() => void onBlockDomain()}>
											{t("message.blockDomain")}
										</DropdownMenuItem>
									)}
								</>
							)}
						</DropdownMenuContent>
					</DropdownMenu>
					<MessageSourceDialog messageId={message.id} open={sourceOpen} onOpenChange={setSourceOpen} />
				</>
			)}
		</div>
	);
}
