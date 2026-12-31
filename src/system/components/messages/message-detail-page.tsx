"use client";
import { confirmDestructive } from "@mailflare/plugin-sdk/host/components/ui/confirm-dialog";

import { authFetch } from "@mailflare/plugin-sdk/host/lib/auth/client";
import { usePathname } from "next/navigation";
import { useMailSearch } from "@mailflare/plugin-sdk/host/components/mail-search/mail-search-context";
import { useMailboxFolders } from "./use-mailbox-folders";
import { messagePlaceText } from "./organize-actions";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownToLine, Cloud, ExternalLink, Folder } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { formatUserDate } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { Tooltip } from "@mailflare/plugin-sdk/host/design-system";
import { markMessageRead } from "../mark-read";
import { isPreviewMode } from "./preview-mode";
import { useSelectedMailbox } from "@mailflare/plugin-sdk/host/components/mailbox-provider";
import { canLabelMailbox } from "@mailflare/plugin-sdk/host/lib/mailboxes/permissions";
import { ContactDetailsTrigger } from "../contacts/contact-details";
import { SenderAvatar } from "./sender-avatar";
import { MessageActions } from "../message-actions/message-actions";
import { MessageReplyBar } from "../message-actions/message-reply-bar";
import { MessageAttachmentViewer } from "../message-attachment-viewer";
import { MessageAttachmentCard } from "../message-attachment-card";
import { MessageInviteCard } from "../message-invite-card";
import { Skeleton } from "@mailflare/plugin-sdk/host/components/ui/skeleton";
import { Button } from "@mailflare/plugin-sdk/host/components/ui/button";
import { usePageLoading } from "@mailflare/plugin-sdk/host/components/page-loading";
import { PreviousMessage } from "../previous-message";
import { ConversationThread } from "./conversation-thread";
import { getConversationSender } from "./conversation-thread-utils";
import { ConversationLabels } from "../labels/conversation-labels";
import { ConversationNotesControlsProvider, ConversationNotesSlot } from "./conversation-notes-slot";
import { MessageDetailNavigation } from "./message-detail-navigation";
import { MessageReadingHeaderButton } from "./message-reading-header-button";
import { ScheduledSendBanner } from "./scheduled-send-banner";
import { FailedDelivery } from "./failed-delivery";
import { formatScheduledSendTime } from "@mailflare/plugin-sdk/host/components/messages/scheduled-send-utils";
import { QuotedEmailToggle } from "./quoted-email-toggle";
import { ThreadMessageActions } from "./thread-message-actions";
import { MessageFlagIcons } from "./message-flags";
import { MessageUnsubscribeButton } from "./unsubscribe-button";
import { MessageDetailsPopover } from "./message-details-panel";
import { SenderCheckNotice } from "./sender-check-notice";
import { useMessageThread } from "./use-message-thread";
import { useLatestMessagesFirst } from "@mailflare/plugin-sdk/host/components/messages/use-latest-messages-first";
import { subscribePendingOverlay } from "@mailflare/plugin-sdk/host/lib/messages/field-store";
import { splitEmailAddressList } from "@mailflare/plugin-sdk/host/lib/email/address";
import { findInviteAttachment } from "@mailflare/plugin-sdk/host/lib/calendar/invite-attachment";
import { formatRecipientAddressList, type RecipientAddressStyle } from "../../lib/email/recipient-display";
import { RecipientList } from "./recipient-list";
import { useMailboxSenderOptions } from "@mailflare/plugin-sdk/host/components/use-mailbox-sender-options";
import { useShowFullRecipientAddresses } from "@mailflare/plugin-sdk/host/components/messages/use-show-full-recipient-addresses";
import type { MessageAttachment, MessageDetailResponse } from "../../lib/email/reader/types";
import {
  fetchMessageDetail,
  getCachedMessageDetailForDisplay,
  getMessageBodyDisplay,
  getMessageHeaderParties,
  getOwnAddressForMessage,
  resolveInlineAttachmentUrls,
} from "../../lib/email/reader/utils";
import { extractCloudAttachments } from "../../lib/email/reader/cloud-attachment-utils";
import { EmailHtmlRenderer } from "@mailflare/plugin-sdk/host/components/messages/email-html-renderer";
import { PluginSlot } from "@mailflare/plugin-sdk/host/plugins/plugin-slot";
import { getEmailAddress } from "@mailflare/plugin-sdk/host/lib/email/address";
import { useRemoteContent } from "./use-remote-content";
import { useMessageContentScroll } from "../../lib/email/reader/use-message-content-scroll";
import { useSendViewStatus } from "./use-send-view-status";
import { MailingListBanner } from "./mailing-list-banner";
import { useMailingListBanner } from "./use-mailing-list-banner";

const EMPTY_ATTACHMENTS: MessageAttachment[] = [];

export default function MessageDetailPage() {
  // From the URL, not route params: opening a message changes only the URL.
  const messageId = usePathname().split("/").filter(Boolean).pop() ?? "";
  return <MessageDetailContent key={messageId} messageId={messageId} />;
}

function MessageDetailContent({ messageId }: { messageId: string }) {
  const { t } = useLanguage();
  const { selectedMailbox, mailboxes: mailboxOptions } = useSelectedMailbox();
  const pathname = usePathname();
  const { query: searchQuery } = useMailSearch();
  const mailboxFolders = useMailboxFolders(selectedMailbox?.id);
  const [data, setData] = useState<MessageDetailResponse | null>(
    () => getCachedMessageDetailForDisplay(messageId) ?? null,
  );
  useSendViewStatus(messageId, data?.scheduledAt);
  const [loading, setLoading] = useState(
    () => !getCachedMessageDetailForDisplay(messageId)?.message,
  );
  const [bodyPending, setBodyPending] = useState(() => {
    const cached = getCachedMessageDetailForDisplay(messageId);
    return !!cached?.message && !cached.body;
  });
  const [bodyError, setBodyError] = useState(false);
  const [previewAttachment, setPreviewAttachment] =
    useState<MessageAttachment | null>(null);
  const [threadExpanded, setThreadExpanded] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [latestMessagesFirst] = useLatestMessagesFirst();
  const { enabled: showFullRecipientAddresses } = useShowFullRecipientAddresses();
  const remote = useRemoteContent(
    data?.message ? getEmailAddress(data.message.fromAddr) : undefined,
    data?.message?.status === "spam",
    !!data?.body,
  );
  usePageLoading(loading, true);
  const thread = useMessageThread(messageId, data?.thread ? data.message?.threadId : undefined, data?.thread);
  const mailboxes = useMailboxSenderOptions(mailboxOptions, !!data?.body && data.message?.direction === "inbound");
  const { scrollRef, handleScroll } = useMessageContentScroll(messageId, loading);
  const [unsubBannerDismissed, dismissUnsubBanner] = useMailingListBanner(messageId);
  // A browser/server response can race the explicit read this reader sends when
  // opening an unread message. Only that operation may preserve read=true.
  const openingRead = useRef(false);

  function markMessageReadOnOpen(id: string) {
    if (openingRead.current || isPreviewMode()) return;
    openingRead.current = true;
    void markMessageRead(id).finally(() => {
      openingRead.current = false;
    });
  }

  useEffect(() => {
    let cancelled = false;

    async function loadMessage() {
      const cachedData = getCachedMessageDetailForDisplay(messageId);
      if (cachedData?.message) {
        setData(cachedData);
        setLoading(false);
        if (!cachedData.message.read) markMessageReadOnOpen(cachedData.message.id);
        if (cachedData.body && cachedData.attachments !== undefined && cachedData.thread !== undefined) {
          setBodyPending(false);
          return;
        }
        setBodyPending(!cachedData.body);
        setBodyError(false);
        try {
          const full = await fetchMessageDetail(messageId, true);
          if (!cancelled) {
            setData(() => {
              // A prefetched body may predate the opening read request.
              if (openingRead.current && full.message) return { ...full, message: { ...full.message, read: true } };
              return full;
            });
            setBodyPending(false);
          }
        } catch {
          if (!cancelled) {
            setBodyPending(false);
            setBodyError(true);
          }
        }
        return;
      }
      setLoading(true);
      const nextData = await fetchMessageDetail(messageId).catch(() => fetchMessageDetail(messageId)).catch(() => ({ error: t("message.notFound") }));
      if (!cancelled) {
        setData(nextData);
        setLoading(false);
        if ("message" in nextData && nextData.message && !nextData.message.read) markMessageReadOnOpen(nextData.message.id);
      }
    }

    void loadMessage();
    return () => {
      cancelled = true;
    };
  }, [messageId]);

  // Read, star and membership changes (including undo) can target the message
  // that is already open. Keep the mounted reader in sync with the detail cache;
  // if a failed/skipped undo invalidated it, fetch the server value explicitly.
  useEffect(() => {
    let cancelled = false;
    function syncCachedState() {
      const cached = getCachedMessageDetailForDisplay(messageId);
      if (!cached?.message) {
        void fetchMessageDetail(messageId, true).then((nextData) => {
          if (cancelled || !("message" in nextData) || !nextData.message) return;
          const nextMessage = nextData.message;
          setData((current) => {
            if (!current?.message) return nextData;
            // Only the explicit opening read may still be in flight; a
            // legitimate unread/timeout result must remain unread.
            const keepRead = openingRead.current;
            return { ...nextData, message: keepRead ? { ...nextMessage, read: true } : nextMessage };
          });
        }).catch(() => undefined);
        return;
      }
      const cachedMessage = cached.message;
      setData((current) => {
        if (!current?.message) return current;
        const next = {
          read: cachedMessage.read,
          starred: cachedMessage.starred,
          status: cachedMessage.status,
          folderId: cachedMessage.folderId,
          snoozedUntil: cachedMessage.snoozedUntil,
        };
        if (
          current.message.read === next.read
          && current.message.starred === next.starred
          && current.message.status === next.status
          && current.message.folderId === next.folderId
          && current.message.snoozedUntil === next.snoozedUntil
        ) return current;
        return { ...current, message: { ...current.message, ...next } };
      });
    }
    window.addEventListener("mailflare:messages-changed", syncCachedState);
    const unsubscribePending = subscribePendingOverlay(syncCachedState);
    return () => {
      cancelled = true;
      window.removeEventListener("mailflare:messages-changed", syncCachedState);
      unsubscribePending();
    };
  }, [messageId]);

  async function retryBody() {
    setBodyPending(true);
    setBodyError(false);
    try {
      const full = await fetchMessageDetail(messageId, true);
      setData(() => {
        if (openingRead.current && full.message) return { ...full, message: { ...full.message, read: true } };
        return full;
      });
      setBodyPending(false);
    } catch {
      setBodyPending(false);
      setBodyError(true);
    }
  }

  const message = data?.message;
  const body = data?.body;
  const attachments = data?.attachments ?? EMPTY_ATTACHMENTS;
  const scheduledAt = data?.scheduledAt;
  const messageMailbox = mailboxes.find((mailbox) => mailbox.id === message?.mailboxId) ?? selectedMailbox;
  const mailboxPermission = mailboxOptions.find((mailbox) => mailbox.id === message?.mailboxId)?.permission ?? selectedMailbox?.permission;
  const canReply = canLabelMailbox(mailboxPermission);
  const currentAccountName =
    messageMailbox?.displayName ?? messageMailbox?.localPart;
  const headerParties = message
    ? getMessageHeaderParties(message, currentAccountName)
    : null;
  const fromName = headerParties?.fromName ?? "";
  const fromAddress = headerParties?.fromAddress ?? "";
  const fromSuffix = <span className="ms-1 hidden text-xs font-normal text-fg-muted sm:inline">&lt;{fromAddress}&gt;</span>;
  const ownAddresses = messageMailbox
    ? messageMailbox.senderAddresses?.length
      ? messageMailbox.senderAddresses
      : [`${messageMailbox.localPart}@${messageMailbox.hostname}`]
    : [];
  const ownAddress = message ? getOwnAddressForMessage(message, ownAddresses) : "";
  const canUnsubscribe = message?.direction === "inbound" && message.status !== "spam" && !!message.hasUnsubscribe;
  const bodyDisplay = useMemo(
    () => getMessageBodyDisplay(body?.textBody, body?.htmlBody, message?.snippet, ownAddress),
    [body?.textBody, body?.htmlBody, message?.snippet, ownAddress],
  );
  const htmlBody = useMemo(
    () => resolveInlineAttachmentUrls(bodyDisplay.htmlBody, message?.id ?? "", attachments),
    [attachments, bodyDisplay.htmlBody, message?.id],
  );
  const quotedHtml = useMemo(
    () => resolveInlineAttachmentUrls(bodyDisplay.quotedHtml, message?.id ?? "", attachments),
    [attachments, bodyDisplay.quotedHtml, message?.id],
  );
  const cloudAttachmentResult = useMemo(
    () => extractCloudAttachments(bodyDisplay.latestContent),
    [bodyDisplay.latestContent],
  );
  const noteEmails = useMemo(() => {
    const style: RecipientAddressStyle = showFullRecipientAddresses ? "full" : "address";
    const emails = thread.messages.map((item) => ({
      id: item.id,
      sender: getConversationSender(item, currentAccountName),
      recipient: item.direction === "outbound" ? noteRecipient(item, style) : undefined,
      createdAt: item.createdAt,
    }));
    if (message && !emails.some((item) => item.id === message.id)) {
      emails.push({ id: message.id, sender: fromName, recipient: message.direction === "outbound" ? noteRecipient(message, style) : undefined, createdAt: message.createdAt });
    }
    return emails;
  }, [thread.messages, message, fromName, currentAccountName, showFullRecipientAddresses]);

  if (loading) {
    return (
      <div className="flex h-full min-h-0 flex-col" aria-busy="true" aria-label={t("common.loading")}>
        <div className="h-[52px] shrink-0" />
        <div className="min-h-0 flex-1 overflow-hidden px-5 pt-3 md:px-8 md:pt-9">
          <div className="mx-auto w-full max-w-[640px] space-y-4">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-7 w-3/4" />
            <div className="flex items-center gap-3 pt-3">
              <Skeleton className="size-10 rounded-full" />
              <div className="space-y-2">
                <Skeleton className="h-3.5 w-36" />
                <Skeleton className="h-3 w-28" />
              </div>
            </div>
            <div className="space-y-2.5 pt-4">
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-11/12" />
              <Skeleton className="h-4 w-4/5" />
              <Skeleton className="h-4 w-5/6" />
              <Skeleton className="h-4 w-2/3" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!message) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-center text-sm text-fg-muted">
        {data?.error ?? t("message.notFound")}
      </div>
    );
  }

  const currentThreadMessage = {
    ...message,
    textBody: body?.textBody ?? null,
    htmlBody: body?.htmlBody ?? null,
    attachments,
  };
  const toEntries = splitEmailAddressList(message.toAddr);
  const ccEntries = splitEmailAddressList(message.ccAddr);
  const bccEntries = splitEmailAddressList(message.bccAddr);
  const onDownloadAllAttachments = async () => {
    const url = `/api/messages/${message.id}/attachments.zip`;
    try {
      const response = await authFetch(url, { method: "HEAD" });
      if (response.status === 409 && !await confirmDestructive(t("attachment.downloadAllFlagged"))) return;
      window.location.assign(response.status === 409 ? `${url}?acknowledge=1` : url);
    } catch {
      window.location.assign(url);
    }
  };

  const messageDate = (withTime: boolean) => scheduledAt
    ? formatScheduledSendTime(scheduledAt, t)
    : formatUserDate(message.createdAt, withTime
      ? { month: "short", day: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }
      : { month: "short", day: "2-digit", year: "numeric" });
  const dayOptions: Intl.DateTimeFormatOptions = { year: "numeric", month: "2-digit", day: "2-digit" };
  const isSameDay = formatUserDate(message.createdAt, dayOptions) === formatUserDate(new Date(), dayOptions);
  const shortTime = formatUserDate(message.createdAt, { hour: "2-digit", minute: "2-digit" });
  const headerDate = scheduledAt
    ? messageDate(true)
    : isSameDay
      ? t("schedule.todayAt", { time: shortTime })
      : messageDate(false);
  const headerDateFull = scheduledAt
    ? messageDate(true)
    : `${messageDate(false)} - ${formatUserDate(message.createdAt, { hour: "2-digit", minute: "2-digit" })}`;
  const hasThreadSiblings = thread.messages.some((threadMessage) => threadMessage.id !== message.id);
  const showsFolderPlace = pathname.startsWith("/labels/") || pathname === "/starred" || pathname.startsWith("/starred/") || !!searchQuery.trim();
  const folderPlace = showsFolderPlace ? messagePlaceText(message, mailboxFolders, t) : null;

  return (<ConversationNotesControlsProvider key={message.threadId ?? message.id}>

    <div className="flex h-full min-h-0 flex-col">
      <div
        className="relative z-10 flex h-[52px] shrink-0 items-center justify-between gap-2 pe-2 [--bar-icon-inset:8px] [--reader-inset:32px] max-md:pe-1 max-md:[--bar-icon-inset:12px] max-md:[--reader-inset:20px] md:pe-3"
        style={{ paddingInlineStart: "max(calc(var(--reader-inset) - var(--bar-icon-inset)), calc((100% - 640px) / 2 - 8px))" }}
      >
        <div className="flex min-w-0 items-center gap-0.5 max-md:gap-1">
          <MessageReadingHeaderButton />
          <MessageActions
            messageId={message.id}
            mailboxId={message.mailboxId}
            senderAddress={message.fromAddr}
            direction={message.direction}
            status={message.status}
            read={message.read}
            unsubscribeUrl={data.unsubscribeUrl ?? data.unsubscribeViaBody}
            subject={message.subject}
            bodyText={body?.textBody}
            ownAddress={ownAddress}
            ownAddresses={ownAddresses}
            message={message}
            messageMeta={message}
            bodyHtml={body?.htmlBody}
            category={message.category}
            senderKey={message.senderAddress}
          />
        </div>
        <MessageDetailNavigation messageId={message.id} unread={message.direction === "inbound" && !message.read} />
      </div>

      <div ref={scrollRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain scrollbar-gutter-stable">
        <div className="px-5 pb-24 pt-3 md:px-8 md:pb-14 md:pt-9">
          <div className="mx-auto w-full max-w-[640px]">
            <div className="mb-6 max-md:mb-4">
              <div className="mb-2.5 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                <ConversationLabels messageId={message.id} labels={message.labels} />
                {folderPlace && (
                  <span title={folderPlace} className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-[13px] leading-[18px] text-fg-muted">
                    <Folder size={13} className="shrink-0" aria-hidden="true" />
                    <span className="truncate">{folderPlace}</span>
                  </span>
                )}
              </div>
              <h1 className="m-0 text-balance text-[24px] font-semibold leading-[30px] tracking-[-0.02em] text-fg" title={message.subject ?? t("list.noSubject")}>
                {message.subject ?? t("list.noSubject")}
              </h1>
            </div>
            <MessageInviteCard key={message.id} messageId={message.id} hasCalendarAttachment={!!findInviteAttachment(attachments)} className="mb-4" />
            <ConversationNotesSlot
              messageId={message.id}
              conversationKey={JSON.stringify([message.mailboxId, message.threadId ?? message.id])}
              emails={noteEmails}
              className=""
            />
          </div>

          <ConversationThread
            currentMessageId={message.id}
            position={latestMessagesFirst ? "after" : "before"}
            messages={thread.messages}
            mailboxId={message.mailboxId}
            currentAccountName={currentAccountName}
            ownAddress={ownAddress}
            ownAddresses={ownAddresses}
            latestMessagesFirst={latestMessagesFirst}
            showFullRecipientAddresses={showFullRecipientAddresses}
            expandedAll={threadExpanded}
            onExpandedAllChange={setThreadExpanded}
          />

          <article data-message-id={message.id} className="min-w-0">
            <div className="mx-auto w-full max-w-[640px]">
              {canUnsubscribe && !unsubBannerDismissed && (
                <MailingListBanner messageId={message.id} onDismiss={dismissUnsubBanner} />
              )}
              <div className="mb-6 flex items-start gap-3 max-md:mb-5">
                <SenderAvatar name={fromName} email={message.fromAddr} size={40} className="h-10 w-10" />
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-baseline justify-between gap-3">
                    <p className="flex min-w-0 items-center gap-1 overflow-hidden">
                      {/* Name and address keep their full width; the button is clipped first. */}
                      <span className="max-w-full shrink-0 truncate text-[15px] font-semibold tracking-[-0.006em] text-fg">
                        {message.direction === "inbound" ? (
                          <ContactDetailsTrigger
                            mailboxId={message.mailboxId}
                            address={message.fromAddr}
                            name={fromName}
                            className="max-w-full truncate align-bottom text-[15px] font-semibold"
                            suffix={fromSuffix}
                          />
                        ) : (
                          <span className="text-[15px] font-semibold">{fromName}{fromSuffix}</span>
                        )}
                      </span>
                      {canUnsubscribe && unsubBannerDismissed && (
                        <span className="shrink-0">
                          <MessageUnsubscribeButton key={message.id} messageId={message.id} />
                        </span>
                      )}
                    </p>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <MessageFlagIcons answered={message.answered} forwarded={message.forwarded} className="me-0.5" />
                      <Tooltip label={headerDateFull}>
                        <p className="whitespace-nowrap px-1 text-xs font-medium tabular-nums text-fg-muted">{headerDate}</p>
                      </Tooltip>
                      <ThreadMessageActions
                        message={currentThreadMessage}
                        mailboxId={message.mailboxId}
                        ownAddress={ownAddress}
                        ownAddresses={ownAddresses}
                        starOnly={!hasThreadSiblings}
                      />
                    </div>
                  </div>
                  <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[12.5px] leading-[18px] text-fg-muted">
                    <p className="min-w-0 truncate [&_button]:max-w-full [&_button]:truncate [&_button]:align-bottom">
                      {t("source.to")}{" "}
                      <RecipientList
                        entries={toEntries}
                        mailboxId={message.mailboxId}
                        style={showFullRecipientAddresses ? "full" : "address"}
                      />
                    </p>
                    <MessageDetailsPopover message={message} open={detailsOpen} onOpenChange={setDetailsOpen} />
                  </div>
                  {ccEntries.length > 0 && (
                    <p className="truncate text-[12.5px] leading-[18px] text-fg-muted [&_button]:max-w-full [&_button]:truncate [&_button]:align-bottom">
                      {t("message.cc")} <RecipientList entries={ccEntries} mailboxId={message.mailboxId} style={showFullRecipientAddresses ? "full" : "address"} />
                    </p>
                  )}
                  {bccEntries.length > 0 && (
                    <p className="truncate text-[12.5px] leading-[18px] text-fg-muted [&_button]:max-w-full [&_button]:truncate [&_button]:align-bottom">
                      {t("message.bcc")} <RecipientList entries={bccEntries} mailboxId={message.mailboxId} style={showFullRecipientAddresses ? "full" : "address"} />
                    </p>
                  )}
                </div>
              </div>

              <SenderCheckNotice
                message={message}
                detailsOpen={detailsOpen}
                onViewDetails={() => setDetailsOpen((open) => !open)}
                announce
                className="mb-4"
              />

              {scheduledAt && (
                <ScheduledSendBanner
                  messageId={message.id}
                  scheduledAt={scheduledAt}
                  onRescheduled={(next) => setData((current) => current ? { ...current, scheduledAt: next } : current)}
                />
              )}
              {message.direction === "outbound" && (message.status === "failed" || message.deliveryFailure) && (
                <FailedDelivery messageId={message.id} failure={message.deliveryFailure} className="mb-4" />
              )}
              <PluginSlot name="message.reader.panel" messageId={message.id} direction={message.direction === "outbound" ? "outbound" : "inbound"} />
            </div>

            {bodyError ? (
              <div role="alert" className="mx-auto w-full max-w-[640px] rounded-[10px] border border-danger-line bg-danger-tint p-4">
                <p className="text-sm text-danger-strong">{t("source.loadFailed")}</p>
                <Button type="button" variant="outline" size="sm" className="mt-3" onClick={() => void retryBody()}>
                  {t("webhooks.retry")}
                </Button>
              </div>
            ) : bodyPending ? (
              <div aria-busy="true" aria-label={t("common.loading")} className="mx-auto w-full max-w-[640px] space-y-3 py-1">
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-11/12" />
                <Skeleton className="h-4 w-4/5" />
                <Skeleton className="h-4 w-5/6" />
              </div>
            ) : htmlBody ? (
              <EmailHtmlRenderer
                key={message.id}
                fitColumn
                html={htmlBody}
                autoAllowRemote={remote.autoAllow}
                onAllowRemote={remote.allowSender}
              />
            ) : (
              <div className="mx-auto w-full max-w-[640px]">
                <pre dir="auto" className="m-0 whitespace-pre-wrap break-words font-sans text-[16px] leading-[1.65] tracking-[-0.003em] text-fg">
                  {cloudAttachmentResult.content}
                </pre>
              </div>
            )}

            <div className="mx-auto w-full max-w-[640px]">
              {quotedHtml && <QuotedEmailToggle html={quotedHtml} autoAllowRemote={remote.autoAllow} onAllowRemote={remote.allowSender} />}
              {bodyDisplay.quotedContent.map((quotedContent) => (
                <PreviousMessage
                  key={`${quotedContent.dateLine}-${quotedContent.content.slice(0, 24)}`}
                  message={quotedContent}
                />
              ))}
            </div>

            {cloudAttachmentResult.attachments.length > 0 && (
              <section className="mx-auto mt-7 w-full max-w-[640px]" aria-label={t("message.cloudFiles", { count: cloudAttachmentResult.attachments.length })}>
                <h2 className="mb-3 text-[13px] font-semibold text-fg">
                  {t("message.cloudFiles", { count: cloudAttachmentResult.attachments.length })}
                </h2>
                <div className="flex flex-wrap gap-2">
                  {cloudAttachmentResult.attachments.map((attachment) => (
                    <a
                      key={attachment.id}
                      href={attachment.url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex max-w-full items-center gap-2.5 rounded-[10px] bg-field py-2 pe-3 ps-2 text-left transition-colors hover:bg-field-hover"
                    >
                      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-line text-fg" aria-hidden="true">
                        <Cloud className="size-4" />
                      </span>
                      <span className="min-w-0">
                        <span className="block max-w-[228px] truncate text-[13px] font-medium leading-[18px] text-fg">
                          {attachment.filename}
                        </span>
                        <span className="block text-xs leading-4 text-fg-muted">
                          {t("message.openFrom", { provider: attachment.provider })}
                        </span>
                      </span>
                      <ExternalLink className="size-4 shrink-0 text-fg-muted" aria-hidden="true" />
                      <span className="sr-only"> ({t("common.opensInNewTab")})</span>
                    </a>
                  ))}
                </div>
              </section>
            )}

            {attachments.length > 0 && (
              <section className="mx-auto mt-7 w-full max-w-[640px]" aria-label={t("message.attachments", { count: attachments.length })}>
                <div className="mb-3 flex items-center justify-between gap-3">
                  <h2 className="text-[13px] font-semibold text-fg">
                    {t("message.attachments", { count: attachments.length })}
                  </h2>
                  <button
                    type="button"
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-accent transition-colors hover:bg-accent-selected"
                    onClick={() => void onDownloadAllAttachments()}
                  >
                    <ArrowDownToLine className="size-3.5" aria-hidden="true" />
                    {t("attachment.downloadAll")}
                  </button>
                </div>
                <div className="flex flex-wrap gap-2">
                  {attachments.map((attachment) => (
                    <MessageAttachmentCard
                      key={attachment.id}
                      attachment={attachment}
                      messageId={message.id}
                      onPreview={setPreviewAttachment}
                    />
                  ))}
                </div>
              </section>
            )}

            {canReply && (
              <div className="mx-auto w-full max-w-[640px]">
                <MessageReplyBar
                  key={message.id}
                  messageId={message.id}
                  mailboxId={message.mailboxId}
                  senderAddress={message.fromAddr}
                  direction={message.direction}
                  subject={message.subject}
                  bodyText={body?.textBody}
                  bodyHtml={body?.htmlBody}
                  ownAddress={ownAddress}
                  ownAddresses={ownAddresses}
                  message={message}
                  messageMeta={message}
                />
              </div>
            )}
          </article>

          <ConversationThread
            currentMessageId={message.id}
            position={latestMessagesFirst ? "before" : "after"}
            messages={thread.messages}
            mailboxId={message.mailboxId}
            currentAccountName={currentAccountName}
            ownAddress={ownAddress}
            ownAddresses={ownAddresses}
            latestMessagesFirst={latestMessagesFirst}
            showFullRecipientAddresses={showFullRecipientAddresses}
            expandedAll={threadExpanded}
            onExpandedAllChange={setThreadExpanded}
          />

          <MessageAttachmentViewer
            attachment={previewAttachment}
            messageId={message.id}
            open={previewAttachment !== null}
            onOpenChange={(open) => {
              if (!open) setPreviewAttachment(null);
            }}
          />
        </div>
      </div>
    </div>
  </ConversationNotesControlsProvider>
  );
}

/** The To and Cc names of an email, for naming an outbound email on a note chip. */
function noteRecipient(message: { toAddr: string; ccAddr?: string | null }, style: RecipientAddressStyle): string | undefined {
  const recipients = [message.toAddr, message.ccAddr]
    .map((list) => formatRecipientAddressList(list, style))
    .filter(Boolean)
    .join(", ");
  return recipients || undefined;
}
