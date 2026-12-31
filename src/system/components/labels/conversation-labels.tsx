"use client";

import { useMessageLabels } from "../../lib/labels/client";
import type { LabelChip } from "@mailflare/plugin-sdk/host/lib/labels/types";
import { cn } from "@mailflare/plugin-sdk/host/lib/utils";

/** The labels of the open message, as a quiet line of dots and names above the subject. */
export function ConversationLabels({ messageId, labels: initialLabels, className }: { messageId: string; labels?: LabelChip[]; className?: string }) {
	const loaded = useMessageLabels(messageId, true);
	const labels = loaded.length > 0 ? loaded : (initialLabels ?? []);
	if (!labels.length) return null;
	return (
		<div className={cn("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[13px] font-medium leading-[18px] text-fg-secondary", className)}>
			{labels.map((label) => (
				<span key={label.id} title={label.name} className="inline-flex min-w-0 items-center gap-2">
					<span
						aria-hidden="true"
						className="size-2 shrink-0 rounded-full"
						style={{ backgroundColor: label.color }}
					/>
					<span className="max-w-48 truncate">{label.name}</span>
				</span>
			))}
		</div>
	);
}
