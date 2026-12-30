"use client";

import clsx from "clsx";
import { X } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { useMailSearch } from "@mailflare/plugin-sdk/host/components/mail-search/mail-search-context";

/** The committed search in the list header: "Search: term" with a remove button. */
export function SearchMark({ compact = false }: { compact?: boolean }) {
	const { t } = useLanguage();
	const { query, setQuery } = useMailSearch();
	const value = query.trim();
	if (!value) return null;
	return (
		<span className={clsx("inline-flex h-6 min-w-0 max-w-full items-center gap-0.5 rounded-[7px] bg-accent-selected ps-2 pe-0.5 text-xs font-medium tracking-[-0.002em] text-fg", compact ? "h-7 pe-0 text-[12.5px]" : "shrink-0")}>
			<span className="min-w-0 truncate">
				{t("search.markLabel")}: <b className="font-semibold">{value}</b>
			</span>
			<button
				type="button"
				onClick={() => setQuery("")}
				aria-label={t("search.clear")}
				title={t("search.clear")}
				className="grid size-5 shrink-0 place-items-center rounded-[5px] text-fg-secondary transition-colors hover:bg-surface-muted hover:text-fg"
			>
				<X size={compact ? 15 : 13} aria-hidden="true" />
			</button>
		</span>
	);
}
