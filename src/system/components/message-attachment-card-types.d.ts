import type { TranslationKey } from "@mailflare/plugin-sdk/host/lib/i18n/types";
import type { MessageAttachment } from "../lib/email/reader/types";

export interface MessageAttachmentCardProps {
	attachment: MessageAttachment;
	messageId: string;
	onPreview: (attachment: MessageAttachment) => void;
}

export type AttachmentVisual = {
	labelKey: TranslationKey;
	thumbnail: "image" | "video" | null;
};
