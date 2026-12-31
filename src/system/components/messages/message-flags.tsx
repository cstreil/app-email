"use client";

import { Forward, Reply } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { cn } from "@mailflare/plugin-sdk/host/lib/utils";

/** Quiet answered/forwarded marks; the label is both the tooltip and the screen reader text. */
export function MessageFlagIcons({
	answered,
	forwarded,
	size = 14,
	className,
}: {
	answered?: boolean;
	forwarded?: boolean;
	size?: number;
	className?: string;
}) {
	const { t } = useLanguage();
	if (!answered && !forwarded) return null;
	return (
		<span className={cn("inline-flex shrink-0 items-center gap-1 text-fg-muted", className)}>
			{answered && (
				<span title={t("message.answered")} className="inline-flex items-center">
					<Reply size={size} aria-hidden="true" className="rtl:-scale-x-100" />
					<span className="sr-only">{t("message.answered")}</span>
				</span>
			)}
			{forwarded && (
				<span title={t("message.forwarded")} className="inline-flex items-center">
					<Forward size={size} aria-hidden="true" className="rtl:-scale-x-100" />
					<span className="sr-only">{t("message.forwarded")}</span>
				</span>
			)}
		</span>
	);
}
