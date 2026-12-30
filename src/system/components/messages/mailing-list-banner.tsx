"use client";

import { Mail, X } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { MessageUnsubscribeButton } from "./unsubscribe-button";

/**
 * Gmail-style notice pinned to the top of an open message that carries a
 * List-Unsubscribe header. Closing it hides the banner for that message; the
 * small inline unsubscribe button next to the sender takes its place.
 */
export function MailingListBanner({ messageId, onDismiss }: { messageId: string; onDismiss: () => void }) {
	const { t } = useLanguage();
	return (
		<div className="mb-3 flex items-center gap-2.5 rounded-[10px] bg-field px-3.5 py-2.5 text-[13px] text-fg-secondary">
			<Mail className="size-4 shrink-0 text-fg-muted" aria-hidden="true" />
			<span className="min-w-0 flex-1">{t("message.mailingListNotice")}</span>
			<MessageUnsubscribeButton messageId={messageId} variant="row" />
			<button
				type="button"
				aria-label={t("navigation.close")}
				onClick={onDismiss}
				className="grid size-8 shrink-0 place-items-center rounded-lg text-fg-muted transition-colors hover:bg-field-hover hover:text-fg"
			>
				<X className="size-3.5" aria-hidden="true" />
			</button>
		</div>
	);
}
