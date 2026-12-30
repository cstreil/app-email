"use client";

import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Skeleton } from "@mailflare/plugin-sdk/host/components/ui/skeleton";
import type { MessageListSkeletonProps } from "./message-list-skeleton-types";

/** Bar widths per placeholder row, varied so the rows read like different emails. */
const ROWS = [
	{ sender: "w-32", subject: "w-3/5", preview: "w-5/6" },
	{ sender: "w-24", subject: "w-4/5", preview: "w-2/3" },
	{ sender: "w-36", subject: "w-2/5", preview: "w-3/4" },
	{ sender: "w-20", subject: "w-2/3", preview: "w-1/2" },
	{ sender: "w-28", subject: "w-1/2", preview: "w-4/5" },
];

/** Placeholder rows matching the three-line split rows and the one-line rows layout. */
export function MessageListSkeleton({ compact }: MessageListSkeletonProps) {
	const { t } = useLanguage();
	return (
		<div role="status" aria-label={t("common.loading")} className="px-1 pb-3">
			{ROWS.map((row, index) => compact ? (
				<div key={index} className="grid min-h-20 grid-cols-[8px_36px_minmax(0,1fr)] items-start gap-x-2 px-2 py-2.5">
					<span className="col-start-1 mt-[7px] block size-[7px] justify-self-center rounded-full bg-transparent" />
					<Skeleton className="col-start-2 row-start-1 size-9 rounded-full" />
					<div className="col-start-3 row-start-1 min-w-0">
						<div className="flex h-5 items-center justify-between gap-3">
							<Skeleton className={`h-3.5 ${row.sender}`} />
							<Skeleton className="h-3 w-10 shrink-0" />
						</div>
						<div className="mt-0 flex h-5 items-center">
							<Skeleton className={`h-3.5 ${row.subject}`} />
						</div>
						<div className="mt-0 flex h-5 items-center">
							<Skeleton className={`h-3 ${row.preview}`} />
						</div>
					</div>
				</div>
			) : (
				<div key={index} className="grid h-11 grid-cols-[12px_28px_minmax(120px,200px)_minmax(0,1fr)_auto] items-center gap-3 px-3">
					<span />
					<Skeleton className="size-7 rounded-full" />
					<Skeleton className={`h-3.5 ${row.sender}`} />
					<div className="flex min-w-0 items-center gap-2">
						<Skeleton className={`h-3.5 ${row.subject}`} />
						<Skeleton className={`h-3 ${row.preview}`} />
					</div>
					<div className="flex w-[74px] justify-end">
						<Skeleton className="h-3 w-10" />
					</div>
				</div>
			))}
		</div>
	);
}
