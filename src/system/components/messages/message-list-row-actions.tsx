"use client";

import { memo, useState } from "react";
import type { ReactNode } from "react";
import { Archive, ArchiveRestore, Clock, FolderMove, Inbox, Mail, MailOpen, MoreVertical, Route, ShieldCheck, Tag, Trash2, Undo2 } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Button } from "@mailflare/plugin-sdk/host/components/ui/button";
import { confirmDestructive } from "@mailflare/plugin-sdk/host/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@mailflare/plugin-sdk/host/components/ui/dialog";
import { Input } from "@mailflare/plugin-sdk/host/components/ui/input";
import { Tooltip } from "@mailflare/plugin-sdk/host/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@mailflare/plugin-sdk/host/design-system";
import { getEmailAddress } from "@mailflare/plugin-sdk/host/lib/email/address";
import type { MessageListRowActionsProps } from "@mailflare/plugin-sdk/host/components/messages/types";
import { MessageUnsubscribeButton } from "./unsubscribe-button";
import type { SnoozePreset } from "./message-list-row-actions-utils";
import { getSnoozePresets, isMessageSnoozed, snoozeMessage, unsnoozeMessage } from "./message-list-row-actions-utils";
import { getUserTimeZone } from "@mailflare/plugin-sdk/host/lib/time/utils";
import { useOptionalSelectedMailbox } from "@mailflare/plugin-sdk/host/components/mailbox-provider";
import { canManageMailbox } from "@mailflare/plugin-sdk/host/lib/mailboxes/permissions";
import { useRuleDialogHost } from "./rule-dialog-host";

type PrimaryAction = {
	label: string;
	icon: ReactNode;
	onClick: () => void;
	disabled?: boolean;
};

function MessageListRowActionsComponent({ message, folder = "inbox", folderId, onAction, compact = false, onSnoozeChange, promotionTarget, onPromotionMove, onMoveTo, onOpenLabels }: MessageListRowActionsProps) {
	const { t } = useLanguage();
	const mailboxContext = useOptionalSelectedMailbox();
	const selectedMailbox = mailboxContext?.selectedMailbox ?? null;
	const mailboxes = mailboxContext?.mailboxes ?? [];
	const canManage = canManageMailbox(mailboxes.find((mailbox) => mailbox.id === message.mailboxId)?.permission ?? selectedMailbox?.permission);
	const [snoozeOpen, setSnoozeOpen] = useState(false);
	const [snoozedUntil, setSnoozedUntil] = useState("");
	const [snoozePresets, setSnoozePresets] = useState<SnoozePreset[]>([]);
	const [snoozing, setSnoozing] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const snoozed = isMessageSnoozed(message.snoozedUntil);
	const readAction = message.read ? "unread" : "read";
	// The row leaves these folders through a state change, so offering the same
	// move as a secondary action would be a no-op or a misleading duplicate.
	const canMarkRead = folder !== "spam" && folder !== "trash";
	const canSnooze = canManage && folder === "inbox" && !folderId;
	const canArchive = canManage && folder === "snoozed";
	const canTrash = canManage && folder !== "spam" && folder !== "trash";
	const canDeleteForever = canManage && (folder === "spam" || folder === "trash");
	const canMoveCategory = !!promotionTarget && !!onPromotionMove;
	const moveCategoryLabel = promotionTarget === "inbox" ? t("promotions.move.toInbox") : t("promotions.move.toPromotions");
	const MoveCategoryIcon = promotionTarget === "inbox" ? Inbox : Tag;
	const ruleMailboxId = message.mailboxId ?? selectedMailbox?.id ?? null;
	const ruleDialogHost = useRuleDialogHost();
	const canCreateRule = canManage && !!ruleMailboxId && !!message.fromAddr && message.direction === "inbound";

	function openSnooze() {
		const presets = getSnoozePresets();
		setSnoozePresets(presets);
		if (!snoozedUntil) setSnoozedUntil(presets[0].value);
		setSnoozeOpen(true);
	}

	async function handleSnooze() {
		setSnoozing(true);
		setError(null);
		try {
			await snoozeMessage(message.id, snoozedUntil);
			setSnoozeOpen(false);
			onSnoozeChange?.(message.id, true);
		} catch (nextError) {
			setError(nextError instanceof Error ? nextError.message : t("snooze.failed"));
		} finally {
			setSnoozing(false);
		}
	}

	async function handleUnsnooze() {
		setSnoozing(true);
		setError(null);
		try {
			await unsnoozeMessage(message.id);
			onSnoozeChange?.(message.id, false);
		} catch (nextError) {
			setError(nextError instanceof Error ? nextError.message : t("snooze.failed"));
		} finally {
			setSnoozing(false);
		}
	}

	async function handleDeleteForever() {
		// A row only deletes the thread members in this folder, not every message
		// the conversation contains elsewhere.
		const count = message.threadMessageIds?.length ?? 1;
		if (!await confirmDestructive(t("delete.confirm", { count }))) return;
		await onAction("delete").catch(() => undefined);
	}

	let primaryAction: PrimaryAction;
	if (folder === "snoozed") {
		primaryAction = {
			label: t("common.unsnooze"),
			icon: <Clock className="h-4 w-4" />,
			onClick: () => void handleUnsnooze(),
			disabled: snoozing,
		};
	} else if (folder === "archived") {
		primaryAction = {
			label: t("common.unarchive"),
			icon: <ArchiveRestore className="h-4 w-4" />,
			onClick: () => void onAction("inbox"),
		};
	} else if (folder === "spam") {
		primaryAction = {
			label: t("common.notSpam"),
			icon: <ShieldCheck className="h-4 w-4" />,
			onClick: () => void onAction("inbox"),
		};
	} else if (folder === "trash") {
		primaryAction = {
			label: t("common.restore"),
			icon: <Undo2 className="h-4 w-4" />,
			onClick: () => void onAction("inbox"),
		};
	} else {
		primaryAction = {
			label: t("common.archive"),
			icon: <Archive className="h-4 w-4" />,
			onClick: () => void onAction("archive"),
		};
	}

	return (
		<>
			{/* Overlay on the row's own surface: one line high in the split list, inside the content cell in the list-only layout. */}
			<div className={compact
				? "pointer-events-none flex h-5 items-center justify-end gap-0 bg-(--row-bg) opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 [&_svg]:h-3.5 [&_svg]:w-3.5"
				: "pointer-events-none absolute end-0 top-1/2 z-20 flex h-7 -translate-y-1/2 items-center justify-end gap-0 bg-(--row-bg) opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100"}
			>
				{message.hasUnsubscribe && (
					<MessageUnsubscribeButton key={message.id} messageId={message.id} variant="row" iconOnly={compact} />
				)}
				{canManage && (
					<Tooltip label={primaryAction.label}>
						<Button
							type="button"
							variant="ghost"
							size="icon"
							disabled={primaryAction.disabled}
							onClick={primaryAction.onClick}
							aria-label={primaryAction.label}
							className={compact ? "size-5 shrink-0 rounded-[5px] p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg" : "size-7 shrink-0 rounded-[7px] p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg"}
						>
							{primaryAction.icon}
						</Button>
					</Tooltip>
				)}
				{canArchive && (
					<Tooltip label={t("common.archive")}>
						<Button type="button" variant="ghost" size="icon" className={compact ? "size-5 shrink-0 rounded-[5px] p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg" : "size-7 shrink-0 rounded-[7px] p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg"} onClick={() => void onAction("archive")} aria-label={t("common.archive")}>
							<Archive className="h-4 w-4" />
						</Button>
					</Tooltip>
				)}
				{canTrash && (
					<Tooltip label={t("common.trash")}>
						<Button type="button" variant="ghost" size="icon" className={compact ? "size-5 shrink-0 rounded-[5px] p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg" : "size-7 shrink-0 rounded-[7px] p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg"} onClick={() => void onAction("trash")} aria-label={t("common.trash")}>
							<Trash2 className="h-4 w-4" />
						</Button>
					</Tooltip>
				)}
				{canDeleteForever && (
					<Tooltip label={t("common.deleteForever")}>
						<Button type="button" variant="ghost" size="icon" className={compact ? "size-5 shrink-0 rounded-[5px] p-0 text-danger hover:bg-surface-muted" : "size-7 shrink-0 rounded-[7px] p-0 text-danger hover:bg-surface-muted"} onClick={() => void handleDeleteForever()} aria-label={t("common.deleteForever")}>
							<Trash2 className="h-4 w-4" />
						</Button>
					</Tooltip>
				)}
				{canMarkRead && (
					<Tooltip label={readAction === "read" ? t("common.markRead") : t("common.markUnread")}>
						<Button type="button" variant="ghost" size="icon" className={compact ? "size-5 shrink-0 rounded-[5px] p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg" : "size-7 shrink-0 rounded-[7px] p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg"} onClick={() => void onAction(readAction)} aria-label={readAction === "read" ? t("common.markRead") : t("common.markUnread")}>
							{readAction === "read" ? <MailOpen className="h-4 w-4" /> : <Mail className="h-4 w-4" />}
						</Button>
					</Tooltip>
				)}
				{canMoveCategory && (
					<Tooltip label={moveCategoryLabel}>
						<Button type="button" variant="ghost" size="icon" className={compact ? "size-5 shrink-0 rounded-[5px] p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg" : "size-7 shrink-0 rounded-[7px] p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg"} onClick={onPromotionMove} aria-label={moveCategoryLabel}>
							<MoveCategoryIcon className="h-4 w-4" />
						</Button>
					</Tooltip>
				)}
				{canSnooze && (
					<Tooltip label={snoozed ? t("common.unsnooze") : t("common.snooze")}>
						<Button type="button" variant="ghost" size="icon" className={compact ? "size-5 shrink-0 rounded-[5px] p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg" : "size-7 shrink-0 rounded-[7px] p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg"} disabled={snoozing} onClick={() => {
							if (snoozed) {
								void handleUnsnooze();
								return;
							}
							openSnooze();
						}} aria-label={snoozed ? t("common.unsnooze") : t("common.snooze")}>
							<Clock className="h-4 w-4" />
						</Button>
					</Tooltip>
				)}
				{(onMoveTo || onOpenLabels) && (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button
								type="button"
								variant="ghost"
								size="icon"
								aria-label={t("common.moreActions")}
								title={t("common.moreActions")}
								className={compact ? "size-5 shrink-0 rounded-[5px] p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg" : "size-7 shrink-0 rounded-[7px] p-0 text-fg-secondary hover:bg-surface-muted hover:text-fg"}
							>
								<MoreVertical className="h-4 w-4" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent variant="raised" sideOffset={4} className="w-48">
							{onMoveTo && (
								<DropdownMenuItem icon={<FolderMove size={16} />} onSelect={() => onMoveTo(message.threadMessageIds ?? [message.id])}>
									{t("common.moveTo")}…
								</DropdownMenuItem>
							)}
							{onOpenLabels && (
								<DropdownMenuItem icon={<Tag size={16} />} onSelect={() => onOpenLabels(message.threadMessageIds ?? [message.id])}>
									{t("navigation.labels")}
								</DropdownMenuItem>
							)}
							{canCreateRule && (
								<>
									{(onMoveTo || onOpenLabels) && <DropdownMenuSeparator />}
									<DropdownMenuItem icon={<Route size={16} />} onSelect={() => {
										if (!ruleMailboxId || !message.fromAddr) return;
										ruleDialogHost?.openCreateRule({ mailboxId: ruleMailboxId, sender: getEmailAddress(message.fromAddr) || message.fromAddr });
									}}>
										{t("rules.create")}
									</DropdownMenuItem>
								</>
							)}
						</DropdownMenuContent>
					</DropdownMenu>
				)}
			</div>

			<Dialog open={snoozeOpen} onOpenChange={setSnoozeOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t("snooze.title")}</DialogTitle>
						<DialogDescription>{t("snooze.description")}</DialogDescription>
					</DialogHeader>
					<div className="space-y-4">
						<div className="grid gap-2 sm:grid-cols-3">
							{snoozePresets.map((preset) => (
								<Button key={preset.labelKey} type="button" variant="outline" size="sm" aria-pressed={snoozedUntil === preset.value} onClick={() => setSnoozedUntil(preset.value)}>
									{t(preset.labelKey)}
								</Button>
							))}
						</div>
						<div className="space-y-2">
							<label htmlFor={`snooze-until-${message.id}`} className="text-sm font-medium text-neutral-700">{t("snooze.selectDateTime", { timeZone: getUserTimeZone() })}</label>
							<Input id={`snooze-until-${message.id}`} type="datetime-local" value={snoozedUntil} onChange={(event) => setSnoozedUntil(event.target.value)} />
						</div>
						{error && <p role="alert" className="text-sm text-red-600">{error}</p>}
						<Button type="button" onClick={() => void handleSnooze()} disabled={snoozing}>
							{snoozing ? t("common.snoozing") : t("common.snooze")}
						</Button>
					</div>
				</DialogContent>
			</Dialog>
		</>
	);
}

export const MessageListRowActions = memo(MessageListRowActionsComponent);
