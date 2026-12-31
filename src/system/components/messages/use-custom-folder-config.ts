"use client";

import { Folder, Tag } from "@mailflare/plugin-sdk/host/components/icons";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { useSelectedMailbox } from "@mailflare/plugin-sdk/host/components/mailbox-provider";
import { folderPathText, orderFolders } from "@mailflare/plugin-sdk/host/lib/folders/tree";
import type { MessageFolderConfig } from "@mailflare/plugin-sdk/host/components/messages/types";
import { useMailboxFolders, useMailboxLabels } from "./use-mailbox-folders";

/** The page of a label: the mail of its conversations wherever it is filed, with the actions of the inbox. */
export function useLabelConfig(labelId: string): MessageFolderConfig | null {
	const { t } = useLanguage();
	const router = useRouter();
	const pathname = usePathname();
	const { selectedMailbox } = useSelectedMailbox();
	const labels = useMailboxLabels(selectedMailbox?.id);
	const folders = useMailboxFolders(selectedMailbox?.id);
	const loaded = labels.some((label) => label.id === labelId);
	const folderMatch = folders.some((folder) => folder.id === labelId);
	const label = labels.find((item) => item.id === labelId);

	useEffect(() => {
		if (label || !selectedMailbox?.id) return;
		if (folderMatch) {
			// Old links pointed at /folders/<id> before folders became real; labels live under /labels.
			router.replace(`${pathname.replace(/^\/labels(?=\/)/, "/folders")}`);
		}
	}, [folderMatch, label, pathname, router, selectedMailbox?.id]);

	if (!label && folderMatch) return null;
	// While the mailbox lists are still loading, render with the route's placeholder title.
	const title = label?.name ?? t("navigation.labels");
	return {
		folder: "inbox" as const,
		labelId,
		title,
		emptyText: "No emails with this label",
		emptyTextKey: "label.empty",
		hrefPrefix: `/labels/${labelId}`,
		icon: Tag,
		iconColor: label?.color ?? undefined,
		showRowBadge: false,
	};
}

/** The page of a real folder: its mail and subfolders' parent link; old label links redirect to /labels. */
export function useFolderConfig(folderId: string): MessageFolderConfig | null {
	const { t } = useLanguage();
	const router = useRouter();
	const pathname = usePathname();
	const { selectedMailbox } = useSelectedMailbox();
	const folders = useMailboxFolders(selectedMailbox?.id);
	const labels = useMailboxLabels(selectedMailbox?.id);
	const folder = folders.find((item) => item.id === folderId);
	const labelMatch = labels.some((label) => label.id === folderId);

	useEffect(() => {
		if (folder || !selectedMailbox?.id) return;
		if (labelMatch) {
			// Old links used /folders/<labelId>; that id is a label now.
			router.replace(`${pathname.replace(/^\/folders(?=\/)/, "/labels")}`);
		}
	}, [folder, labelMatch, pathname, router, selectedMailbox?.id]);

	if (!folder && labelMatch) return null;
	const path = folder ? folderPathText(folders, folderId, " / ") : t("navigation.folders");
	const parent = folder?.parentId ?? null;
	const parentPath = parent ? folderPathText(folders, parent, " / ") : undefined;
	return {
		folder: "inbox" as const,
		folderId,
		title: path,
		emptyText: "No emails in this folder",
		emptyTextKey: "folders.emptyFolder",
		hrefPrefix: `/folders/${folderId}`,
		icon: Folder,
		iconColor: folder?.color || undefined,
		parentId: parent,
		parentPath,
		subfolders: orderFolders(folders.filter((item) => item.parentId === folderId)).map((item) => ({ id: item.id, name: item.name })),
		showRowBadge: false,
	};
}

/** Kept as the label layout's entry point. */
export const useCustomFolderConfig = useLabelConfig;
