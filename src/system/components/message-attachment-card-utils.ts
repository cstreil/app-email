import type { MessageAttachment } from "../lib/email/reader/types";
import type { AttachmentVisual } from "./message-attachment-card-types";
import { getAttachmentFileUrl, getAttachmentPreviewKind } from "./message-attachment-viewer-utils";

type AttachmentRiskAnswer = { ok: boolean; json(): Promise<unknown> };

/**
 * Only a successful risk probe that explicitly answers "ok" clears a file for direct download.
 * Flagged files, error answers and failed probes go through the preview warning instead, so a
 * 409 error body is never saved under the attachment's filename.
 */
export async function isAttachmentRiskCleared(request: () => Promise<AttachmentRiskAnswer>): Promise<boolean> {
	try {
		const response = await request();
		if (!response.ok) return false;
		const risk = (await response.json()) as { level?: unknown } | null;
		return risk?.level === "ok";
	} catch {
		return false;
	}
}

/** Starts the browser download for an attachment that already passed its risk check. */
export function startAttachmentDownload(messageId: string, attachmentId: string, filename: string): void {
	const link = document.createElement("a");
	link.href = getAttachmentFileUrl(messageId, attachmentId, "download");
	link.download = filename;
	document.body.appendChild(link);
	link.click();
	link.remove();
}

/** The short type mark on an attachment tile: the file extension, at most four characters. */
export function getAttachmentMark(attachment: Pick<MessageAttachment, "filename" | "type">): string {
	const name = attachment.filename.trim();
	const dot = name.lastIndexOf(".");
	if (dot > 0 && dot < name.length - 1) return name.slice(dot + 1).slice(0, 4).toUpperCase();
	const subtype = attachment.type.split("/")[1]?.split(";")[0]?.trim().toLowerCase();
	if (!subtype) return "FILE";
	if (subtype === "plain") return "TXT";
	return subtype.slice(0, 4).toUpperCase();
}

export function getAttachmentVisual(
	attachment: Pick<MessageAttachment, "filename" | "type">,
): AttachmentVisual {
	const type = attachment.type.toLowerCase();
	const filename = attachment.filename.toLowerCase();
	const previewKind = getAttachmentPreviewKind(attachment);

	if (previewKind === "image") return { labelKey: "attachment.image", thumbnail: "image" };
	if (previewKind === "video") return { labelKey: "attachment.video", thumbnail: "video" };
	if (previewKind === "audio") return { labelKey: "attachment.audio", thumbnail: null };
	if (previewKind === "pdf") return { labelKey: "attachment.pdf", thumbnail: null };
	if (
		type.includes("spreadsheet") ||
		type.includes("excel") ||
		type === "text/csv" ||
		/\.(csv|xls|xlsx|ods)$/.test(filename)
	) return { labelKey: "attachment.spreadsheet", thumbnail: null };
	if (
		type.includes("presentation") ||
		type.includes("powerpoint") ||
		/\.(ppt|pptx|odp)$/.test(filename)
	) return { labelKey: "attachment.presentation", thumbnail: null };
	if (
		type.includes("zip") ||
		type.includes("compressed") ||
		type.includes("archive") ||
		/\.(zip|rar|7z|tar|gz|bz2)$/.test(filename)
	) return { labelKey: "attachment.archive", thumbnail: null };
	if (
		type.includes("json") ||
		type.includes("xml") ||
		type.includes("javascript") ||
		type.includes("typescript") ||
		/\.(js|jsx|ts|tsx|json|xml|html|css|md|yml|yaml)$/.test(filename)
	) return { labelKey: "attachment.code", thumbnail: null };
	if (previewKind === "text" || type.includes("word") || /\.(doc|docx|odt|rtf|txt)$/.test(filename)) {
		return { labelKey: "attachment.document", thumbnail: null };
	}
	return { labelKey: "attachment.file", thumbnail: null };
}
