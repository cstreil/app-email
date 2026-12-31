"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { formatUserDate } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { AlertTriangle, ChevronDown, ChevronUp, ChevronsUpDown, Paperclip } from "@mailflare/plugin-sdk/host/components/icons";
import { authFetch } from "@mailflare/plugin-sdk/host/lib/auth/client";
import { QuotedEmailToggle } from "./quoted-email-toggle";
import { SenderAvatar } from "./sender-avatar";
import { MessageAttachmentViewer } from "../message-attachment-viewer";
import { getAttachmentFileUrl } from "../message-attachment-viewer-utils";
import { isAttachmentRiskCleared, startAttachmentDownload } from "../message-attachment-card-utils";
import type { MessageAttachment } from "../../lib/email/reader/types";
import { runSingleMessageAction } from "@mailflare/plugin-sdk/host/components/message-actions/utils";
import { EmailHtmlRenderer } from "@mailflare/plugin-sdk/host/components/messages/email-html-renderer";
import { useRemoteContent } from "./use-remote-content";
import { getMessageBodyDisplay, resolveInlineAttachmentUrls } from "../../lib/email/reader/utils";

import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import type { TranslationKey } from "@mailflare/plugin-sdk/host/lib/i18n/types";
import { cn } from "@mailflare/plugin-sdk/host/lib/utils";
import type { ConversationMessageCardProps, ConversationThreadProps } from "./conversation-thread-types";
import { ThreadMessageActions } from "./thread-message-actions";
import { MessageDetailsPopover } from "./message-details-panel";
import { SenderCheckBadge, SenderCheckNotice } from "./sender-check-notice";
import { PluginSlot } from "@mailflare/plugin-sdk/host/plugins/plugin-slot";
import { MessageFollowUpStatus } from "../follow-ups/message-follow-up-status";
import { FailedDelivery } from "./failed-delivery";
import {
	getConversationRecipients,
	getConversationSender,
	getConversationSenderEmail,
	partitionThread,
} from "./conversation-thread-utils";
import { Skeleton } from "@mailflare/plugin-sdk/host/design-system";
import { RowLabels } from "./row-labels";
import { useDeferredConversationBody } from "./use-deferred-conversation-body";
import { isPreviewMode } from "./preview-mode";

/**
 * The other messages of a conversation, oldest to newest (or newest first when
 * the reader chose that): slim folded rows that open into a quiet card. The
 * message the reader opened is rendered by the page itself.
 */
export function ConversationThread({
	currentMessageId,
	position,
	messages,
	mailboxId,
	currentAccountName,
	ownAddress,
	ownAddresses,
	latestMessagesFirst,
	expandedAll,
	onExpandedAllChange,
	showFullRecipientAddresses = false,
}: ConversationThreadProps) {
	const { t } = useLanguage();
	const slice = partitionThread(messages, currentMessageId, position, latestMessagesFirst);
	const revealTarget = useRef<string | null>(null);

	// A note chip can point at an email inside the conversation.
	useEffect(() => {
		function reveal(event: Event) {
			const id = (event as CustomEvent<string>).detail;
			if (!slice.some((message) => message.id === id)) return;
			revealTarget.current = id;
			onExpandedAllChange(true);
		}
		window.addEventListener("mailflare:reveal-message", reveal);
		return () => window.removeEventListener("mailflare:reveal-message", reveal);
	}, [messages, currentMessageId, position, latestMessagesFirst, onExpandedAllChange, slice]);

	useEffect(() => {
		if (!expandedAll || revealTarget.current === null) return;
		const id = revealTarget.current;
		revealTarget.current = null;
		document.querySelector(`[data-message-id="${CSS.escape(id)}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" });
	}, [expandedAll]);

	if (slice.length === 0) return null;
	const expandLabel = t(position === "before" ? "thread.messagesCollapsed.older" : "thread.messagesCollapsed.newer", { count: slice.length });

	return (
		<section
			aria-label={position === "before" ? t("thread.earlier") : t("thread.later")}
			className={cn("mx-auto w-full max-w-[640px]", position === (latestMessagesFirst ? "before" : "after") ? "py-6" : "pb-6")}
		>
			<ol className="flex flex-col gap-2">
				{slice.map((message) => (
					<li key={message.id}>
						<ConversationMessageCard
							message={message}
							mailboxId={mailboxId}
							currentAccountName={currentAccountName}
							ownAddress={ownAddress}
							ownAddresses={ownAddresses}
							defaultExpanded={expandedAll}
							showFullRecipientAddresses={showFullRecipientAddresses}
						/>
					</li>
				))}
			</ol>
			{!expandedAll && (
				<div className="mt-2 flex justify-center">
					<button
						type="button"
						onClick={() => onExpandedAllChange(true)}
						aria-label={t("thread.expand", { label: expandLabel })}
						title={t("thread.expand", { label: expandLabel })}
						className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-fg-muted transition-colors hover:bg-surface-muted hover:text-fg"
					>
						<ChevronsUpDown className="size-3.5" aria-hidden="true" />
						{expandLabel}
					</button>
				</div>
			)}
		</section>
	);
}

export function ConversationMessageCard({
	message,
	mailboxId,
	currentAccountName,
	ownAddress,
	ownAddresses,
	defaultExpanded = false,
	showFullRecipientAddresses = false,
}: ConversationMessageCardProps) {
	const { t } = useLanguage();
	const [locallyExpanded, setLocallyExpanded] = useState(defaultExpanded);
	const [prevDefault, setPrevDefault] = useState(defaultExpanded);
	if (defaultExpanded !== prevDefault) {
		setPrevDefault(defaultExpanded);
		setLocallyExpanded(defaultExpanded);
	}
	const [locallyRead, setLocallyRead] = useState(message.read);
	const [detailsOpen, setDetailsOpen] = useState(false);
	const [previewAttachment, setPreviewAttachment] = useState<MessageAttachment | null>(null);
	const expanded = locallyExpanded;
	const deferredBody = useDeferredConversationBody(message, expanded);
	const sender = getConversationSender(message, currentAccountName);
	const senderEmail = getConversationSenderEmail(message);
	const remote = useRemoteContent(expanded ? senderEmail : undefined, message.status === "spam", expanded);
	const recipients = getConversationRecipients(message, showFullRecipientAddresses ? "full" : "address");
	const outbound = message.direction === "outbound";
	const attachments = message.attachments.filter((attachment) => attachment.disposition === "attachment");
	const deliveryFailed = outbound && (message.status === "failed" || !!message.deliveryFailure);
	const deliveryUnconfirmed = !message.deliveryFailure || message.deliveryFailure.kind === "unconfirmed" || message.deliveryFailure.outcomeUnknown;

	const [prevRead, setPrevRead] = useState(message.read);
	if (message.read !== prevRead) {
		setPrevRead(message.read);
		setLocallyRead(message.read);
	}

	// A note chip can point at this email while the card is folded.
	useEffect(() => {
		function reveal(event: Event) {
			if ((event as CustomEvent<string>).detail === message.id) setLocallyExpanded(true);
		}
		window.addEventListener("mailflare:reveal-message", reveal);
		return () => window.removeEventListener("mailflare:reveal-message", reveal);
	}, [message.id]);

	const body = useMemo(() => {
		if (!expanded) return null;
		if (!deferredBody.value) return null;
		const display = getMessageBodyDisplay(deferredBody.value.textBody, deferredBody.value.htmlBody, message.snippet);
		return {
			html: resolveInlineAttachmentUrls(display.htmlBody, message.id, message.attachments),
			text: display.latestContent,
			quotedHtml: resolveInlineAttachmentUrls(display.quotedHtml, message.id, message.attachments),
		};
	}, [expanded, message.id, message.snippet, message.attachments, deferredBody.value]);

	const timestamp = formatUserDate(message.createdAt, { month: "short", day: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
	const preview = message.snippet || t("thread.noPreview");
	const collapseKey = "thread.collapse" as TranslationKey;
	const collapseLabel = t(collapseKey) === collapseKey ? "Collapse" : t(collapseKey);

	function expand() {
		setLocallyExpanded((current) => !current);
		if (locallyExpanded || locallyRead || isPreviewMode()) return;
		setLocallyRead(true);
		void runSingleMessageAction(message.id, "read", { undo: false }).catch(() => setLocallyRead(false));
	}

	async function downloadAttachment(attachment: MessageAttachment) {
		const cleared = await isAttachmentRiskCleared(() => authFetch(getAttachmentFileUrl(message.id, attachment.id, "risk")));
		if (!cleared) {
			setPreviewAttachment(attachment);
			return;
		}
		startAttachmentDownload(message.id, attachment.id, attachment.filename);
	}

	return (
		<article data-message-id={message.id} className="min-w-0">
			{!expanded ? (
				<div className="flex min-w-0 items-center gap-2.5 rounded-[10px] bg-field ps-2.5 pe-3 transition-colors hover:bg-field-hover max-md:ps-2 max-md:pe-2.5">
					<button
						type="button"
						onClick={expand}
						aria-expanded={false}
						className="flex min-h-[52px] min-w-0 flex-1 items-center gap-2.5 py-2 text-left max-md:gap-2"
					>
						<SenderAvatar name={sender} email={message.fromAddr} size={32} className="h-8 w-8" />
						<span className="max-w-[34%] shrink-0 truncate text-[13.5px] font-semibold tracking-[-0.005em] text-fg max-md:max-w-[34%]">
							{sender}
						</span>
						<span className="min-w-0 flex-1 truncate text-[13px] text-fg-muted">{preview}</span>
						<RowLabels labels={message.labels} className="max-w-[28%] shrink-0" />
						{!locallyRead && <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />}
						<SenderCheckBadge message={message} />
						{deliveryFailed && (
							<span
								className={cn(
									"inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
									deliveryUnconfirmed ? "bg-amber-100 text-amber-800" : "bg-red-100 text-red-800",
								)}
							>
								<AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
								{t(deliveryUnconfirmed ? "message.delivery.unknownTitle" : "message.delivery.failedTitle")}
							</span>
						)}
						{attachments.length > 0 && (
							<Paperclip className="hidden size-3.5 shrink-0 text-fg-muted sm:block" aria-label={t("thread.attachmentCount", { count: attachments.length })} />
						)}
						<span className="shrink-0 text-xs font-medium tabular-nums text-fg-muted max-md:hidden">{timestamp}</span>
						<ChevronDown className="size-4 shrink-0 text-fg-muted" aria-hidden="true" />
					</button>
				</div>
			) : (
				<div className="rounded-[10px] bg-field px-3.5 pb-4 pt-3 max-md:px-3 max-md:pb-4 max-md:pt-3">
					<div className="flex items-start gap-2.5">
						<SenderAvatar name={sender} email={message.fromAddr} size={32} className="h-8 w-8" />
						<div className="min-w-0 flex-1">
							<div className="flex min-w-0 items-baseline justify-between gap-3">
								<span className="truncate text-[13.5px] font-semibold tracking-[-0.005em] text-fg">
									{sender}
									<span className="ms-1 hidden text-xs font-normal text-fg-muted sm:inline">&lt;{senderEmail}&gt;</span>
								</span>
								<span className="shrink-0 text-xs font-medium tabular-nums text-fg-muted">{timestamp}</span>
							</div>
							<div className="mt-0.5 flex min-w-0 items-center gap-1 text-[12.5px] leading-[18px] text-fg-muted">
								{recipients && <span className="truncate">{t("thread.to", { recipients })}</span>}
								<MessageDetailsPopover message={message} open={detailsOpen} onOpenChange={setDetailsOpen} />
							</div>
							<RowLabels labels={message.labels} className="mt-1" />
						</div>
						<ThreadMessageActions
							message={message}
							mailboxId={mailboxId}
							ownAddress={ownAddress}
							ownAddresses={ownAddresses}
						/>
						<button
							type="button"
							onClick={expand}
							aria-expanded={true}
							aria-label={collapseLabel}
							title={collapseLabel}
							className="-me-1 -mt-1 grid size-7 shrink-0 place-items-center rounded-lg text-fg-muted transition-colors hover:bg-field-hover hover:text-fg max-md:size-10"
						>
							<ChevronUp size={16} aria-hidden="true" />
						</button>
					</div>
					{outbound && (message.status === "failed" || message.deliveryFailure) && (
						<FailedDelivery messageId={message.id} failure={message.deliveryFailure} className="mt-3" />
					)}
					<SenderCheckNotice
						message={message}
						detailsOpen={detailsOpen}
						onViewDetails={() => setDetailsOpen((open) => !open)}
						className="mt-3"
					/>
					{!body && (
						<div className="mt-3 py-1" aria-busy={!deferredBody.failed}>
							{deferredBody.failed ? (
								<button type="button" className="rounded-lg px-2 py-1 text-xs font-medium text-accent hover:bg-accent-selected" onClick={deferredBody.retry}>
									{t("webhooks.retry")}
								</button>
							) : (
								<div className="space-y-2">
									<Skeleton className="h-3.5 w-full" aria-label={t("common.loading")} />
									<Skeleton className="h-3.5 w-4/5" />
								</div>
							)}
						</div>
					)}
					{body && (
						<div className="mt-3">
							<PluginSlot name="message.reader.panel" messageId={message.id} direction={outbound ? "outbound" : "inbound"} />
							{outbound && message.status !== "draft" && <MessageFollowUpStatus messageId={message.id} />}
							{body.html ? (
								<EmailHtmlRenderer html={body.html} autoAllowRemote={remote.autoAllow} onAllowRemote={remote.allowSender} />
							) : (
								<div dir="auto" className="max-w-full whitespace-pre-wrap break-words text-[15px] leading-[1.62] tracking-[-0.002em] text-fg max-md:text-[16px] max-md:leading-[1.65]">
									{body.text}
								</div>
							)}
							{body.quotedHtml && <QuotedEmailToggle html={body.quotedHtml} autoAllowRemote={remote.autoAllow} onAllowRemote={remote.allowSender} />}
							{attachments.length > 0 && (
								<ul className="mt-4 flex flex-wrap gap-2">
									{attachments.map((attachment) => (
										<li key={attachment.id}>
											<a
												href={getAttachmentFileUrl(message.id, attachment.id, "download")}
												onClick={(event) => {
													if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
													event.preventDefault();
													void downloadAttachment(attachment);
												}}
												className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-surface px-2.5 py-1.5 text-xs text-fg-secondary transition-colors hover:text-fg"
											>
												<Paperclip className="size-3 shrink-0" aria-hidden="true" />
												<span className="max-w-56 truncate">{attachment.filename}</span>
											</a>
										</li>
									))}
								</ul>
							)}
						</div>
					)}
				</div>
			)}
			{previewAttachment && (
				<MessageAttachmentViewer
					attachment={previewAttachment}
					messageId={message.id}
					open
					onOpenChange={(nextOpen) => { if (!nextOpen) setPreviewAttachment(null); }}
				/>
			)}
		</article>
	);
}
