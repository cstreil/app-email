"use client";

import { useState } from "react";
import { alertDialog } from "@mailflare/plugin-sdk/host/components/ui/confirm-dialog";
import { useRouter } from "next/navigation";
import { CalendarClock } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { useCompose } from "@mailflare/plugin-sdk/host/components/compose/compose-context";
import { authFetch } from "@mailflare/plugin-sdk/host/lib/auth/client";
import { clearMessageDetailCache } from "@mailflare/plugin-sdk/host/lib/messages/detail-cache";
import { ScheduledSendReschedule } from "./scheduled-send-reschedule";
import { formatScheduledSendTime } from "@mailflare/plugin-sdk/host/components/messages/scheduled-send-utils";

/** Shown above a scheduled message; rescheduling moves the send time, editing or
 * cancelling returns it to Drafts. */
export function ScheduledSendBanner({ messageId, scheduledAt, onRescheduled }: { messageId: string; scheduledAt: string; onRescheduled?: (scheduledAt: string) => void }) {
	const { t } = useLanguage();
	const router = useRouter();
	const { openDraftComposer } = useCompose();
	const [cancelling, setCancelling] = useState(false);
	const [rescheduling, setRescheduling] = useState(false);

	async function cancelSend(edit: boolean) {
		setCancelling(true);
		try {
			const response = await authFetch(`/api/messages/${messageId}/cancel-schedule`, { method: "POST" });
			if (!response.ok) throw new Error("Unable to cancel");
			clearMessageDetailCache();
			window.dispatchEvent(new Event("mailflare:messages-changed"));
			router.push("/drafts");
			if (edit) openDraftComposer(messageId);
		} catch {
			void alertDialog(t("schedule.cancelFailed"));
			setCancelling(false);
		}
	}

	async function reschedule(date: Date) {
		setRescheduling(true);
		try {
			const response = await authFetch(`/api/messages/${messageId}/reschedule`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ scheduledAt: date.toISOString() }),
			});
			if (!response.ok) throw new Error("Unable to reschedule");
			clearMessageDetailCache();
			window.dispatchEvent(new Event("mailflare:messages-changed"));
			onRescheduled?.(date.toISOString());
		} catch {
			void alertDialog(t("schedule.rescheduleFailed"));
		} finally {
			setRescheduling(false);
		}
	}

	return (
		<div className="mb-4 flex flex-wrap items-center gap-3 rounded-[10px] bg-field px-3.5 py-2.5 text-[13px] text-fg-secondary">
			<CalendarClock className="size-4.5 shrink-0 text-fg-muted" aria-hidden="true" />
			<span className="min-w-0 flex-1">{t("schedule.sendScheduledFor", { when: formatScheduledSendTime(scheduledAt, t) })}</span>
			<ScheduledSendReschedule scheduledAt={scheduledAt} disabled={cancelling || rescheduling} onPick={(date) => void reschedule(date)} />
			<button
				type="button"
				onClick={() => void cancelSend(true)}
				disabled={cancelling || rescheduling}
				className="shrink-0 rounded-lg px-2 py-1 font-medium text-accent transition-colors hover:bg-accent-selected disabled:opacity-50"
			>
				{t("agent.activity.editDraft")}
			</button>
			<button
				type="button"
				onClick={() => void cancelSend(false)}
				disabled={cancelling || rescheduling}
				className="shrink-0 rounded-lg px-2 py-1 font-medium text-accent transition-colors hover:bg-accent-selected disabled:opacity-50"
			>
				{t("schedule.cancelSend")}
			</button>
		</div>
	);
}
