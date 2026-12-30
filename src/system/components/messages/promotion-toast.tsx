"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Loader2 } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { applyAlwaysForSender } from "../../lib/promotions/move-client";
import { isToastPaused, remainingAfter } from "@mailflare/plugin-sdk/host/lib/promotions/move-utils";
import { cn } from "@mailflare/plugin-sdk/host/lib/utils";
import {
	dismissPromotionToast,
	getPromotionToast,
	subscribePromotionToast,
	type PromotionToastEntry,
} from "./promotion-toast-store";

/** Long enough to reach with the keyboard; hover or focus stops the countdown altogether (WCAG 2.2.1). */
const TOAST_DURATION_MS = 15_000;

function focusMainSurface() {
	const main = document.getElementById("main-content");
	if (!main) return;
	if (!main.hasAttribute("tabindex")) main.tabIndex = -1;
	main.focus({ preventScroll: true });
}

/** The result of "Move to Promotions / Inbox", with an optional "Always for <sender>" follow-up. */
export function PromotionToast() {
	const { t } = useLanguage();
	const toast = useSyncExternalStore(subscribePromotionToast, getPromotionToast, () => null);
	// One live region that is always mounted, so assistive technology announces each new message.
	const text = toast ? t(toast.copy.key, toast.copy.vars) : "";
	return (
		<>
			<div role={toast?.tone === "error" ? "alert" : "status"} aria-live={toast?.tone === "error" ? "assertive" : "polite"} aria-atomic="true" className="sr-only">
				{text && <span key={toast?.id + text}>{text}</span>}
			</div>
			{toast && <ToastBody key={toast.id} toast={toast} text={text} />}
		</>
	);
}

function ToastBody({ toast, text }: { toast: PromotionToastEntry; text: string }) {
	const { t } = useLanguage();
	const [holds, setHolds] = useState({ hover: false, focus: false });
	const paused = isToastPaused(holds) || !!toast.always?.working;
	const remaining = useRef(TOAST_DURATION_MS);
	// A new result (after "Always for ...") gets a fresh countdown.
	const stamp = `${toast.copy.key}:${!!toast.always}`;
	// Declared before the timer effect: on a change its cleanup runs first, then this reset, then the timer restarts.
	useEffect(() => {
		remaining.current = TOAST_DURATION_MS;
	}, [stamp]);

	useEffect(() => {
		if (paused) return;
		const startedAt = Date.now();
		const timer = window.setTimeout(() => dismissPromotionToast(toast.id), remaining.current);
		return () => {
			window.clearTimeout(timer);
			remaining.current = remainingAfter(remaining.current, startedAt, Date.now());
		};
	}, [paused, stamp, toast.id]);

	function dismiss() {
		dismissPromotionToast(toast.id);
		focusMainSurface();
	}

	const always = toast.always;
	const buttonClass = "inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13.5px] font-semibold text-accent transition-colors hover:bg-accent-selected focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus max-md:min-h-11";
	return (
		<section
			role="region"
			aria-label={t("promotions.toast.region")}
			tabIndex={0}
			onPointerEnter={() => setHolds((current) => ({ ...current, hover: true }))}
			onPointerLeave={() => setHolds((current) => ({ ...current, hover: false }))}
			onFocusCapture={() => setHolds((current) => ({ ...current, focus: true }))}
			onBlurCapture={(event) => {
				const next = event.relatedTarget;
				if (!next || !event.currentTarget.contains(next as Node)) setHolds((current) => ({ ...current, focus: false }));
			}}
			onKeyDown={(event) => {
				if (event.key === "Escape") dismiss();
			}}
			className={cn(
				"fixed z-[120] flex min-h-12 w-[calc(100vw-24px)] max-w-[26rem] items-start gap-4 rounded-xl bg-surface py-2 pe-1.5 ps-[18px] text-[13.5px] font-medium tracking-[-0.003em] shadow-toast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
				"inset-x-0 bottom-[calc(var(--app-bar-height,0px)+env(safe-area-inset-bottom,0px)+16px)] mx-auto max-md:z-[500]",
				"md:bottom-6 md:mx-0 md:w-[min(26rem,calc(100vw-3rem))] md:[inset-inline-end:auto] md:[inset-inline-start:calc(var(--app-rail-width,0px)+1.5rem)]",
				toast.tone === "error" ? "text-danger-strong" : toast.tone === "warn" ? "text-warning" : "text-fg",
			)}
		>
			<p className="min-w-0 flex-1 break-words py-0.5">{text}</p>
			{always && (
				<button
					type="button"
					aria-disabled={always.working || undefined}
					aria-label={t(always.target === "inbox" ? "promotions.always.labelInbox" : "promotions.always.labelPromotions", { sender: always.senderAddress })}
					onClick={() => { if (!always.working) void applyAlwaysForSender(toast.id, always); }}
					className={cn(buttonClass, always.working && "cursor-wait opacity-70")}
				>
					{always.working && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
					<span className="max-w-48 truncate">{t("promotions.always.button", { sender: always.senderAddress })}</span>
				</button>
			)}
			<button
				type="button"
				onClick={dismiss}
				aria-label={t("promotions.toast.dismiss")}
				className="-me-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-base leading-none text-fg-muted transition-colors hover:bg-field hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus max-md:size-11"
			>
				<span aria-hidden="true">×</span>
			</button>
		</section>
	);
}
