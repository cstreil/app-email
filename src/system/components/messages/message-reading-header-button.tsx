"use client";

import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Tooltip } from "@mailflare/plugin-sdk/host/components/ui/tooltip";
import { useMessageListVisibility } from "./message-list-visibility";
import { ArrowLeft } from "@mailflare/plugin-sdk/host/components/icons";

/** Back to the list, shown when the reader has the whole width to itself. */
export function MessageReadingHeaderButton() {
	const { t } = useLanguage();
	const { singleColumn, backHref, backLabel } = useMessageListVisibility();
	if (!singleColumn) return null;
	const label = t("message.nav.backTo", { folder: backLabel });

	return (
		<Tooltip label={label} className="inline-flex">
			<button
				type="button"
				onClick={() => window.history.pushState(null, "", backHref)}
				aria-label={label}
				title={label}
				className="grid size-9 shrink-0 place-items-center rounded-[9px] text-fg-secondary transition-colors hover:bg-surface-muted hover:text-fg max-md:size-11 max-md:rounded-[10px]"
			>
				<ArrowLeft size={20} />
			</button>
		</Tooltip>
	);
}
