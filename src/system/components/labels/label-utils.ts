export type LabelOrderRow = {
	id: string;
	name: string;
	sortOrder?: number | null;
};

function compareLabels(a: LabelOrderRow, b: LabelOrderRow): number {
	const order = (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
	if (order !== 0) return order;
	return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

/** Labels in their own order: sort order, then name, then id. */
export function orderedLabels<T extends LabelOrderRow>(rows: T[]): T[] {
	return [...rows].sort(compareLabels);
}

/**
 * The order updates for dragging `movingId` before or after `targetId`.
 * Every label whose sort order changes is renumbered 0..n-1.
 */
export function reorderLabelOrder<T extends LabelOrderRow>(
	rows: T[],
	movingId: string,
	targetId: string,
	position: "before" | "after",
): Array<{ id: string; sortOrder: number }> {
	const sorted = orderedLabels(rows);
	const moving = sorted.find((row) => row.id === movingId);
	const target = sorted.find((row) => row.id === targetId);
	if (!moving || !target || moving.id === target.id) return [];
	const rest = sorted.filter((row) => row.id !== moving.id);
	let index = rest.findIndex((row) => row.id === targetId);
	if (index === -1) return [];
	if (position === "after") index += 1;
	const ordered = [...rest.slice(0, index), moving, ...rest.slice(index)];
	const updates: Array<{ id: string; sortOrder: number }> = [];
	ordered.forEach((row, sortOrder) => {
		if ((row.sortOrder ?? 0) !== sortOrder) updates.push({ id: row.id, sortOrder });
	});
	return updates;
}

/** The updates that move one label one place up (-1) or down (1). */
export function moveLabelOrder<T extends LabelOrderRow>(
	rows: T[],
	labelId: string,
	direction: -1 | 1,
): Array<{ id: string; sortOrder: number }> {
	const sorted = orderedLabels(rows);
	const index = sorted.findIndex((row) => row.id === labelId);
	const neighbour = sorted[index + direction];
	if (index === -1 || !neighbour) return [];
	return reorderLabelOrder(rows, labelId, neighbour.id, direction === 1 ? "after" : "before");
}
