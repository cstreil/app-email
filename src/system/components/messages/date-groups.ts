import { getUserTimeZone, zonedDateFields } from "@mailflare/plugin-sdk/host/lib/time/utils";

export type MessageDateGroupKey = "today" | "yesterday" | "week" | "older";
export type DatedRow = { createdAt: string };

function localDayNumber(value: Date, timeZone: string): number {
	const fields = zonedDateFields(value, timeZone);
	return Date.UTC(fields.getUTCFullYear(), fields.getUTCMonth(), fields.getUTCDate()) / 86_400_000;
}

/**
 * Which date heading a message belongs under, in the person's time zone and calendar: local calendar days,
 * never 24-hour chunks. `week` is the previous seven local days; anything older is under `older`.
 */
export function groupMessageDate(createdAt: string, now: Date | number = new Date(), timeZone = getUserTimeZone()): MessageDateGroupKey {
	const parsed = new Date(createdAt);
	if (Number.isNaN(parsed.getTime())) return "today";
	const today = localDayNumber(now instanceof Date ? now : new Date(now), timeZone);
	const day = localDayNumber(parsed, timeZone);
	const difference = today - day;
	if (difference <= 0) return "today";
	if (difference === 1) return "yesterday";
	if (difference <= 7) return "week";
	return "older";
}

/** Split an already newest-first list into the four headings, keeping the order and dropping empty groups. */
export function groupMessagesByDate<T extends DatedRow>(
	messages: T[],
	options: { now?: Date | number; timeZone?: string } = {},
): Array<{ key: MessageDateGroupKey; messages: T[] }> {
	const now = options.now ?? new Date();
	const timeZone = options.timeZone ?? getUserTimeZone();
	const groups: Array<{ key: MessageDateGroupKey; messages: T[] }> = [];
	for (const message of messages) {
		const key = groupMessageDate(message.createdAt, now, timeZone);
		const last = groups.at(-1);
		if (last && last.key === key) last.messages.push(message);
		else groups.push({ key, messages: [message] });
	}
	return groups;
}

export const DATE_GROUP_LABEL_KEYS = {
	today: "list.group.today",
	yesterday: "list.group.yesterday",
	week: "list.group.week",
	older: "list.group.older",
} as const;
