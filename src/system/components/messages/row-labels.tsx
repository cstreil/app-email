"use client";

import { useLayoutEffect, useRef, useState } from "react";

export type RowLabel = { id: string; name: string; color: string };

/**
 * Label dots with names in a row's preview line. As many labels as fit are shown; the rest are folded into "+n".
 * A hidden copy carries the natural widths so widening the panel brings labels back.
 */
export function RowLabels({ labels, className = "" }: { labels?: RowLabel[]; className?: string }) {
	const containerRef = useRef<HTMLSpanElement>(null);
	const measureRef = useRef<HTMLSpanElement>(null);
	const signature = (labels ?? []).map((label) => `${label.id}:${label.name}`).join("\u0000");
	const [visibleCount, setVisibleCount] = useState(labels?.length ?? 0);

	useLayoutEffect(() => {
		const container = containerRef.current;
		const measure = measureRef.current;
		if (!container || !measure || !labels?.length) {
			setVisibleCount(0);
			return;
		}
		const update = () => {
			// The container shrinks to the labels that fit, so measuring it would be circular: use the
			// preview line's width and the 55% cap the row gives the labels.
			const parentWidth = container.parentElement?.clientWidth ?? 0;
			const width = parentWidth > 0 ? parentWidth * 0.55 : container.clientWidth;
			if (width <= 0) {
				setVisibleCount(labels.length);
				return;
			}
			const children = Array.from(measure.children) as HTMLElement[];
			let used = 0;
			let count = 0;
			for (let index = 0; index < children.length; index += 1) {
				const itemWidth = children[index].offsetWidth + 6;
				// Reserve room for "+n" when further labels would not fit.
				const reserve = index < children.length - 1 ? 26 : 0;
				if (used + itemWidth + reserve > width) break;
				used += itemWidth;
				count += 1;
			}
			setVisibleCount(count);
		};
		update();
		const observer = new ResizeObserver(update);
		observer.observe(container);
		return () => observer.disconnect();
	// eslint-disable-next-line react-hooks/exhaustive-deps -- signature covers the label names and ids.
	}, [signature]);

	if (!labels?.length) return null;
	const visible = labels.slice(0, Math.min(visibleCount, labels.length));
	const hidden = labels.slice(visible.length);
	return (
		<span ref={containerRef} className={`relative inline-flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap ${className}`}>
			<span ref={measureRef} aria-hidden="true" className="pointer-events-none invisible absolute inset-y-0 start-0 flex h-0 items-center gap-1.5 overflow-hidden whitespace-nowrap">
				{labels.map((label) => (
					<span key={label.id} className="inline-flex shrink-0 items-center gap-1.5 text-[12.5px] font-normal tracking-[-0.002em]">
						<span className="size-2 shrink-0 rounded-full" />
						<span className="max-w-24 truncate">{label.name}</span>
					</span>
				))}
			</span>
			{visible.map((label) => (
				<span key={label.id} title={label.name} className="inline-flex shrink-0 items-center gap-1.5 text-[12.5px] font-normal tracking-[-0.002em] text-fg-secondary">
					<span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: label.color }} aria-hidden="true" />
					<span className="max-w-24 truncate">{label.name}</span>
				</span>
			))}
			{hidden.length > 0 && (
				<span title={hidden.map((label) => label.name).join(", ")} className="shrink-0 text-xs font-medium tabular-nums text-fg-secondary">+{hidden.length}</span>
			)}
		</span>
	);
}
