"use client";

import { MailOpen } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import type { TranslationKey } from "@mailflare/plugin-sdk/host/lib/i18n/types";
import { useReaderHeaderEnd } from "./reading-layout-menu";
import type { EmptyMessagePaneProps } from "@mailflare/plugin-sdk/host/components/messages/types";

/** The reader column before a message is opened: a calm placeholder, the reading layout menu stays reachable. */
export function EmptyMessagePane({}: EmptyMessagePaneProps) {
	const { t } = useLanguage();
	const headerEnd = useReaderHeaderEnd();
	const hintKey = "message.noneSelectedHint" as TranslationKey;
	const hint = t(hintKey);
	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-[52px] shrink-0 items-center justify-end pe-3 max-md:pe-1">{headerEnd}</div>
			<div className="flex min-h-0 flex-1 flex-col items-center justify-center px-7 pb-16 text-center">
				<div className="mb-4 grid size-16 shrink-0 place-items-center rounded-full bg-field text-fg-muted">
					<MailOpen size={28} aria-hidden="true" />
				</div>
				<h2 className="m-0 mb-1.5 text-[16px] font-semibold tracking-[-0.012em] text-fg">{t("message.noneSelected")}</h2>
				{hint !== hintKey && (
					<p className="m-0 max-w-[264px] text-[13.5px] leading-[1.5] text-fg-muted">{hint}</p>
				)}
			</div>
		</div>
	);
}
