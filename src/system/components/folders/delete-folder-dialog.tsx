"use client";

import { useEffect, useState } from "react";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Radio } from "@mailflare/plugin-sdk/host/design-system";
import type { FolderCountsMap } from "@mailflare/plugin-sdk/host/lib/folders/types";
import { deleteFolder } from "../../lib/folders/client";
import { folderDeleteImpact, type FolderRow } from "./folder-utils";
import { folderErrorText } from "../messages/organize-actions";

/** Confirms deleting a folder: says how many emails and subfolders go, and where the emails move. */
export function DeleteFolderDialog({
	open,
	onOpenChange,
	folder,
	folders,
	counts,
	onDeleted,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	folder: { id: string; name: string } | null;
	folders: FolderRow[];
	counts: FolderCountsMap | undefined;
	onDeleted?: (result: { deleted: string[]; moved: number }) => void;
}) {
	const { t } = useLanguage();
	const [mailTo, setMailTo] = useState<"archive" | "trash">("archive");
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!open) return;
		setMailTo("archive");
		setError(null);
		setPending(false);
	}, [open, folder?.id]);

	const impact = folder ? folderDeleteImpact(folders, folder.id, counts) : { mails: 0, subfolders: 0 };

	async function confirm() {
		if (!folder || pending) return;
		setPending(true);
		setError(null);
		try {
			const result = await deleteFolder(folder.id, mailTo);
			onOpenChange(false);
			onDeleted?.(result);
		} catch (caught) {
			setError(folderErrorText(t, caught, "navigation.deleteFolderFailed"));
		} finally {
			setPending(false);
		}
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-[440px] max-md:inset-x-0 max-md:bottom-0 max-md:top-auto max-md:left-0 max-md:max-h-[85dvh] max-md:w-full max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-b-none max-md:rounded-t-panel max-md:pb-[max(1.25rem,env(safe-area-inset-bottom))]">
				<DialogHeader>
					<DialogTitle>{folder ? t("folders.deleteTitle", { name: folder.name }) : t("common.delete")}</DialogTitle>
					<DialogDescription>
						{t("folders.deleteSummary", { mails: impact.mails, folders: impact.subfolders })}
					</DialogDescription>
				</DialogHeader>
				<fieldset className="space-y-2">
					<legend className="mb-2 text-sm font-medium text-fg">{t("folders.deleteMoveTo")}</legend>
					<label className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-control px-2 py-2 text-sm text-fg hover:bg-surface-muted">
						<Radio name="folder-delete-mail-to" value="archive" checked={mailTo === "archive"} disabled={pending} onChange={() => setMailTo("archive")} />
						{t("common.archive")}
					</label>
					<label className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-control px-2 py-2 text-sm text-fg hover:bg-surface-muted">
						<Radio name="folder-delete-mail-to" value="trash" checked={mailTo === "trash"} disabled={pending} onChange={() => setMailTo("trash")} />
						{t("common.trash")}
					</label>
				</fieldset>
				{error && <p role="alert" className="mt-3 text-sm text-danger">{error}</p>}
				<div className="mt-5 flex justify-end gap-2">
					<Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>
						{t("common.cancel")}
					</Button>
					<Button type="button" variant="destructive" onClick={() => void confirm()} disabled={!folder || pending}>
						{pending ? t("common.loading") : t("common.delete")}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
