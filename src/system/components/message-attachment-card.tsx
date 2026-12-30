"use client";

import { useState } from "react";
import { ArrowDownToLine, Loader2, Play } from "@mailflare/plugin-sdk/host/components/icons";
import { authFetch } from "@mailflare/plugin-sdk/host/lib/auth/client";
import { formatAttachmentSize } from "../lib/email/reader/utils";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import type { MessageAttachmentCardProps } from "./message-attachment-card-types";
import { getAttachmentFileUrl } from "./message-attachment-viewer-utils";
import { getAttachmentMark, getAttachmentVisual, isAttachmentRiskCleared, startAttachmentDownload } from "./message-attachment-card-utils";

/** A compact tile: type mark, name, size; the body opens the preview, the arrow downloads. */
export function MessageAttachmentCard({
	attachment,
	messageId,
	onPreview,
}: MessageAttachmentCardProps) {
	const { t } = useLanguage();
	const visual = getAttachmentVisual(attachment);
	const mark = getAttachmentMark(attachment);
	const typeLabel = t(visual.labelKey);
	const previewUrl = getAttachmentFileUrl(messageId, attachment.id, "preview");
	const [downloading, setDownloading] = useState(false);

	async function download() {
		if (downloading) return;
		setDownloading(true);
		try {
			// A file flagged as risky is only downloaded after its warning was seen in the preview.
			const cleared = await isAttachmentRiskCleared(() => authFetch(getAttachmentFileUrl(messageId, attachment.id, "risk")));
			if (!cleared) {
				onPreview(attachment);
				return;
			}
			startAttachmentDownload(messageId, attachment.id, attachment.filename);
		} finally {
			setDownloading(false);
		}
	}

	return (
		<div className="inline-flex max-w-full items-center gap-2.5 rounded-[10px] bg-field py-2 pe-1.5 ps-2 transition-colors hover:bg-field-hover">
			<button
				type="button"
				onClick={() => onPreview(attachment)}
				title={attachment.filename}
				className="flex min-w-0 items-center gap-2.5 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
			>
				<span className="relative grid h-9 w-9 shrink-0 place-items-center overflow-hidden rounded-lg bg-line text-[9.5px] font-bold tracking-[0.035em] text-fg">
					{visual.thumbnail === "image" ? (
						<img src={previewUrl} alt="" loading="lazy" className="h-full w-full object-cover" />
					) : visual.thumbnail === "video" ? (
						<>
							<video src={previewUrl} muted preload="metadata" playsInline className="h-full w-full object-cover" aria-hidden="true" />
							<span className="absolute inset-0 grid place-items-center bg-black/25 text-white">
								<Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
							</span>
						</>
					) : (
						<span aria-hidden="true">{mark}</span>
					)}
				</span>
				<span className="min-w-0">
					<span className="block max-w-[228px] truncate text-[13px] font-medium leading-[18px] text-fg max-md:max-w-[190px]">
						{attachment.filename}
					</span>
					<span className="block text-xs leading-4 tabular-nums text-fg-muted">
						{formatAttachmentSize(attachment.size)}
						<span className="sr-only"> · {typeLabel}</span>
					</span>
				</span>
			</button>
			<button
				type="button"
				onClick={() => void download()}
				disabled={downloading}
				aria-label={`${t("attachment.download")}: ${attachment.filename}`}
				title={t("attachment.download")}
				className="grid size-8 shrink-0 place-items-center rounded-lg text-fg-muted transition-colors hover:bg-field-hover hover:text-fg disabled:opacity-50"
			>
				{downloading ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <ArrowDownToLine size={16} aria-hidden="true" />}
			</button>
		</div>
	);
}
