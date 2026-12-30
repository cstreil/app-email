"use client";

import { Forward, ReplyAll } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Tooltip } from "@mailflare/plugin-sdk/host/design-system";
import { getEmailAddress, getEmailDisplayName } from "@mailflare/plugin-sdk/host/lib/email/address";
import type { TranslationKey } from "@mailflare/plugin-sdk/host/lib/i18n/types";
import type { ReplyActionsInput } from "@mailflare/plugin-sdk/host/components/message-actions/types";
import { useReplyActions } from "./use-reply-actions";

/** The quiet reply field under the message, with reply all and forward beside it. */
export function MessageReplyBar(props: ReplyActionsInput) {
	const { t } = useLanguage();
	const { handleReply, handleForward, canReplyAll, canForward, pending, error } = useReplyActions(props);
	const target = props.direction === "inbound"
		? props.message?.fromAddr ?? props.senderAddress
		: props.message?.toAddr ?? "";
	const replyName = getEmailDisplayName(target) || getEmailAddress(target);
	const replyKey = "message.replyTo" as TranslationKey;
	const translated = replyName ? t(replyKey, { name: replyName }) : "";
	const replyLabel = translated && translated !== replyKey
		? translated
		: `${t("message.reply")}${replyName ? ` ${t("thread.to", { recipients: replyName })}` : ""}`;
	const sideButton = "grid size-12 shrink-0 place-items-center rounded-field bg-field text-fg-secondary transition-colors hover:bg-field-hover hover:text-fg disabled:pointer-events-none disabled:opacity-40";

	return (
		<div className="mt-8 max-md:mt-6">
			<div className="flex items-center gap-2">
				<button
					type="button"
					disabled={pending}
					onClick={() => void handleReply("reply")}
					title={t("message.reply")}
					className="h-12 min-w-0 flex-1 truncate rounded-field bg-field px-4 text-start text-[14.5px] font-normal tracking-[-0.003em] text-fg-secondary transition-colors hover:bg-field-hover hover:text-fg disabled:pointer-events-none disabled:opacity-50"
				>
					{replyLabel} …
				</button>
				{canReplyAll && (
					<Tooltip label={t("message.replyAll")}>
						<button
							type="button"
							disabled={pending}
							onClick={() => void handleReply("replyAll")}
							aria-label={t("message.replyAll")}
							title={t("message.replyAll")}
							className={sideButton}
						>
							<ReplyAll size={20} />
						</button>
					</Tooltip>
				)}
				{canForward && (
					<Tooltip label={t("message.forward")}>
						<button
							type="button"
							disabled={pending}
							onClick={handleForward}
							aria-label={t("message.forward")}
							title={t("message.forward")}
							className={sideButton}
						>
							<Forward size={20} />
						</button>
					</Tooltip>
				)}
			</div>
			{error && <p role="alert" className="mt-2 text-xs text-danger">{error}</p>}
		</div>
	);
}
