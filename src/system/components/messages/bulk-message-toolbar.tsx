"use client";

import { Archive, ArchiveRestore, FolderMove, Mail, MailOpen, MoreVertical, ShieldAlert, ShieldCheck, Tag, Trash2, Undo2 } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { useSelectedMailbox } from "@mailflare/plugin-sdk/host/components/mailbox-provider";
import { canLabelMailbox, canManageMailbox } from "@mailflare/plugin-sdk/host/lib/mailboxes/permissions";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, Toolbar, ToolbarButton, ToolbarDivider } from "@mailflare/plugin-sdk/host/design-system";
import { supportsPermanentDelete } from "@mailflare/plugin-sdk/host/lib/messages/permanent-delete-utils";
import type { BulkMessageAction } from "@mailflare/plugin-sdk/host/app/api/messages/bulk/types";
import type { BulkMessageToolbarProps } from "@mailflare/plugin-sdk/host/components/messages/types";

export function BulkMessageToolbar({
	selectedCount,
	hasUnreadSelection,
	hideSelectedCount = false,
	onAction,
	onClearSelection,
	pending,
	folder,
	selectedIds = [],
	onOpenMove,
	onOpenLabels,
}: BulkMessageToolbarProps) {
	const { t } = useLanguage();
	const { selectedMailbox } = useSelectedMailbox();
	const canManage = canManageMailbox(selectedMailbox?.permission);
	const canLabel = canLabelMailbox(selectedMailbox?.permission);
	// In archived, spam and trash the usual button would be a no-op, so it becomes the way back to the inbox.
	const archive = folder === "archived"
		? { action: "inbox", label: t("common.unarchive"), Icon: ArchiveRestore }
		: { action: "archive", label: t("common.archive"), Icon: Archive };
	const spam = folder === "spam"
		? { action: "inbox", label: t("common.notSpam"), Icon: ShieldCheck }
		: { action: "spam", label: t("common.reportSpam"), Icon: ShieldAlert };
	const trash = folder === "trash"
		? { action: "inbox", label: t("common.restore"), Icon: Undo2 }
		: { action: "trash", label: t("common.delete"), Icon: Trash2 };
	// Trash and Spam also offer the irreversible delete; the page confirms before running it.
	const canDeleteForever = supportsPermanentDelete(folder);
	const showMoreMenu = canManage || (canLabel && !!onOpenLabels);
	const openMove = () => {
		if (onOpenMove) onOpenMove(selectedIds);
	};
	const openLabels = () => {
		if (onOpenLabels) onOpenLabels(selectedIds);
	};
	return (
		<Toolbar aria-label={t("toolbar.messageActions")} className="w-full gap-3">
			{!hideSelectedCount && (
				<span className="mr-2 text-sm font-medium text-fg">
					{t("common.selectedCount", { count: selectedCount })}
				</span>
			)}
			<span className="flex-1 md:hidden" />
			{canManage && (
				<>
					<ToolbarButton label={archive.label} tooltipClassName="max-md:hidden" icon={<archive.Icon size={18} />} onClick={() => onAction(archive.action as BulkMessageAction)} disabled={pending} />
					<ToolbarButton label={spam.label} tooltipClassName="max-md:hidden" icon={<spam.Icon size={18} />} onClick={() => onAction(spam.action as BulkMessageAction)} disabled={pending} />
					<ToolbarButton label={trash.label} icon={<trash.Icon size={18} />} onClick={() => onAction(trash.action as BulkMessageAction)} disabled={pending} />
					{canDeleteForever && (
						<ToolbarButton label={t("common.deleteForever")} destructive icon={<Trash2 size={18} />} onClick={() => onAction("delete")} disabled={pending} />
					)}
					<ToolbarDivider />
					<ToolbarButton label={t("common.moveTo")} tooltipClassName="max-md:hidden" className="max-md:hidden" icon={<FolderMove size={18} />} onClick={openMove} disabled={pending || !onOpenMove} />
				</>
			)}
			{canLabel && (
				<ToolbarButton label={t("navigation.labels")} tooltipClassName="max-md:hidden" className="max-md:hidden" icon={<Tag size={18} />} onClick={openLabels} disabled={pending || !onOpenLabels} />
			)}
			<ToolbarButton
				label={hasUnreadSelection ? t("common.markRead") : t("common.markUnread")}
				icon={hasUnreadSelection ? <MailOpen size={18} /> : <Mail size={18} />}
				onClick={() => onAction(hasUnreadSelection ? "read" : "unread")}
				disabled={pending}
			/>
			{showMoreMenu && (
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<ToolbarButton label={t("common.moreActions")} tooltipClassName="md:hidden" className="md:hidden" icon={<MoreVertical size={18} />} disabled={pending} />
					</DropdownMenuTrigger>
					<DropdownMenuContent variant="raised" sideOffset={4} className="min-w-44 md:hidden">
						{canManage && onOpenMove && (
							<DropdownMenuItem icon={<FolderMove className="h-4 w-4" />} onSelect={openMove}>{t("common.moveTo")}…</DropdownMenuItem>
						)}
						{canLabel && onOpenLabels && (
							<DropdownMenuItem icon={<Tag className="h-4 w-4" />} onSelect={openLabels}>{t("navigation.labels")}</DropdownMenuItem>
						)}
						{canManage && (
							<>
								<DropdownMenuSeparator />
								<DropdownMenuItem icon={<archive.Icon className="h-4 w-4" />} onSelect={() => onAction(archive.action as BulkMessageAction)}>{archive.label}</DropdownMenuItem>
								<DropdownMenuItem icon={<spam.Icon className="h-4 w-4" />} onSelect={() => onAction(spam.action as BulkMessageAction)}>{spam.label}</DropdownMenuItem>
								<DropdownMenuItem icon={<trash.Icon className="h-4 w-4" />} onSelect={() => onAction(trash.action as BulkMessageAction)}>{trash.label}</DropdownMenuItem>
								{canDeleteForever && (
									<DropdownMenuItem destructive icon={<Trash2 className="h-4 w-4" />} onSelect={() => onAction("delete")}>{t("common.deleteForever")}</DropdownMenuItem>
								)}
							</>
						)}
					</DropdownMenuContent>
				</DropdownMenu>
			)}
		</Toolbar>
	);
}
