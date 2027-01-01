import { CAPABILITY_LABELS, CAPABILITY_LABELS_DEPRECATED, LIMITS } from "./constants";
import { invalidArguments, unsupportedFilter, unsupportedSort } from "./errors";
import { labelChangesSince } from "./changes";
import { listAccessibleLabels, labelObject, findAccessibleLabel, compareLabels } from "./labels";
import { listJmapMailboxes } from "./access";
import { getEmailState, getLabelState } from "./state";
import { isArgumentObject, responseMap } from "./request-utils";
import { isValidKeyword, normalizeKeyword } from "./keywords";
import { createLabel, deleteLabel, LabelError, updateLabel } from "@mailflare/plugin-sdk/host/lib/labels/service";
import type { Comparator, JmapContext, JmapMethodHandler, JmapSetError } from "./types";

const UNKNOWN_METHOD = { type: "unknownMethod", description: `This method needs the ${CAPABILITY_LABELS} capability` };

function hasLabelsCapability(ctx: JmapContext): boolean {
	return !!ctx.using?.some((capability) => capability === CAPABILITY_LABELS || capability === CAPABILITY_LABELS_DEPRECATED);
}

const LABEL_PROPERTIES = new Set(["id", "mailboxId", "name", "color", "keyword", "sortOrder"]);
const LABEL_FILTERS: Record<string, true> = { mailboxId: true, name: true };
const LABEL_SORT_PROPERTIES: Record<string, true> = { name: true, sortOrder: true };
/** The collations the Session advertises, each as the folding it applies before comparing. */
const LABEL_COLLATIONS: Record<string, (value: string) => string> = {
	"i;ascii-casemap": (value) => value.replace(/[A-Z]/g, (char) => char.toLowerCase()),
	"i;unicode-casemap": (value) => value.toLowerCase(),
};
const DEFAULT_COLLATION = "i;unicode-casemap";

function pickLabel(label: ReturnType<typeof labelObject>, properties: unknown): Record<string, unknown> {
	if (properties === undefined || properties === null) return label;
	if (!Array.isArray(properties) || properties.some((property) => typeof property !== "string")) {
		throw invalidArguments("properties must be an array of property names or null");
	}
	const unknown = properties.filter((property) => !LABEL_PROPERTIES.has(property));
	if (unknown.length) throw invalidArguments(`Unknown Label properties: ${unknown.join(", ")}`);
	const picked: Record<string, unknown> = { id: label.id };
	for (const property of properties) picked[property] = label[property as keyof typeof label];
	return picked;
}

export const labelGet: JmapMethodHandler = async (ctx, args) => {
	if (!hasLabelsCapability(ctx)) return UNKNOWN_METHOD;
	const ids = args.ids as string[] | null | undefined;
	if (ids !== undefined && ids !== null && (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))) throw invalidArguments("ids must be an array of ids or null");
	const properties = args.properties;
	const all = await listAccessibleLabels(ctx);
	if (!ids && all.length > LIMITS.maxObjectsInGet) {
		return { type: "requestTooLarge", description: "Label/get without ids cannot return more than 200 labels; use Label/query to page through them" };
	}
	const wanted = ids ? all.filter((label) => ids.includes(label.id)) : all;
	const found = new Set(wanted.map((label) => label.id));
	return {
		accountId: ctx.accountId,
		state: await getLabelState(ctx),
		list: wanted.map((label) => pickLabel(labelObject(label), properties)),
		notFound: ids ? ids.filter((id) => !found.has(id)) : [],
	};
};

function compareLabelNames(left: string, right: string, collation: string): number {
	const fold = LABEL_COLLATIONS[collation];
	const a = fold(left);
	const b = fold(right);
	return a < b ? -1 : a > b ? 1 : 0;
}

function labelComparators(value: unknown): Comparator[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value) || value.some((item) => !isArgumentObject(item) || typeof item.property !== "string")) {
		throw invalidArguments("sort must be an array of comparators");
	}
	for (const item of value as Array<Record<string, unknown>>) {
		if (!Object.hasOwn(LABEL_SORT_PROPERTIES, item.property as string)) throw unsupportedSort(`Cannot sort labels by ${String(item.property)}`);
		const collation = item.collation === undefined || item.collation === null ? DEFAULT_COLLATION : item.collation;
		if (typeof collation !== "string" || !Object.hasOwn(LABEL_COLLATIONS, collation)) throw unsupportedSort(`Unsupported collation: ${String(item.collation)}`);
		if (item.isAscending !== undefined && typeof item.isAscending !== "boolean") {
			throw invalidArguments("sort isAscending must be a boolean");
		}
	}
	return value as Comparator[];
}

export const labelQuery: JmapMethodHandler = async (ctx, args) => {
	if (!hasLabelsCapability(ctx)) return UNKNOWN_METHOD;
	if (args.filter !== undefined && args.filter !== null && !isArgumentObject(args.filter)) throw invalidArguments("filter must be an object");
	const filter = (args.filter ?? {}) as Record<string, unknown>;
	for (const key of Object.keys(filter)) {
		if (!Object.hasOwn(LABEL_FILTERS, key)) throw unsupportedFilter(`Unsupported Label filter condition: ${key}`);
	}
	if ("mailboxId" in filter && typeof filter.mailboxId !== "string") throw invalidArguments("mailboxId filter must be an id");
	if ("name" in filter && typeof filter.name !== "string") throw invalidArguments("name filter must be a string");
	const comparators = labelComparators(args.sort);

	let position = 0;
	if (args.position !== undefined && args.position !== null) {
		if (typeof args.position !== "number" || !Number.isInteger(args.position)) throw invalidArguments("position must be an integer");
		position = args.position;
	}
	let requestedLimit: number | null = null;
	if (args.limit !== undefined && args.limit !== null) {
		if (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 0) throw invalidArguments("limit must be a non-negative integer");
		requestedLimit = args.limit;
	}
	// Keep the ids usable as a #ids back reference into Label/get.
	const limit = requestedLimit === null ? LIMITS.maxObjectsInGet : Math.min(requestedLimit, LIMITS.maxObjectsInGet);
	const anchor = args.anchor;
	if (anchor !== undefined && anchor !== null && typeof anchor !== "string") throw invalidArguments("anchor must be an id");
	let anchorOffset = 0;
	if (args.anchorOffset !== undefined && args.anchorOffset !== null) {
		if (typeof args.anchorOffset !== "number" || !Number.isInteger(args.anchorOffset)) throw invalidArguments("anchorOffset must be an integer");
		anchorOffset = args.anchorOffset;
	}
	if (args.calculateTotal !== undefined && args.calculateTotal !== null && typeof args.calculateTotal !== "boolean") {
		throw invalidArguments("calculateTotal must be a boolean");
	}

	const [mailboxes, all] = await Promise.all([listJmapMailboxes(ctx), listAccessibleLabels(ctx)]);
	const mailboxOrder = new Map(mailboxes.map((mailbox, index) => [mailbox.id, index]));
	const filterName = typeof filter.name === "string" ? filter.name.toLowerCase() : null;
	const rows = all.filter((label) => {
		if (typeof filter.mailboxId === "string" && label.mailboxId !== filter.mailboxId) return false;
		if (filterName !== null && !label.name.toLowerCase().includes(filterName)) return false;
		return true;
	});
	rows.sort((left, right) => {
		for (const item of comparators) {
			const raw = item.property === "sortOrder" ? left.sortOrder - right.sortOrder : compareLabelNames(left.name, right.name, item.collation ?? DEFAULT_COLLATION);
			if (raw !== 0) return item.isAscending === false ? -raw : raw;
		}
		return compareLabels(left, right, mailboxOrder);
	});
	const total = rows.length;
	if (anchor != null) {
		const index = rows.findIndex((label) => label.id === anchor);
		if (index < 0) return { type: "anchorNotFound" };
		// An offset that reaches before the first result clamps to 0 (RFC 8620 §5.5).
		position = Math.max(index + anchorOffset, 0);
	} else if (position < 0) {
		position = Math.max(total + position, 0);
	}
	return {
		accountId: ctx.accountId,
		queryState: await getLabelState(ctx),
		canCalculateChanges: false,
		position,
		ids: rows.slice(position, position + limit).map((label) => label.id),
		...(args.calculateTotal === true ? { total } : {}),
		...(requestedLimit === null || requestedLimit > limit ? { limit } : {}),
	};
};

export const labelChanges: JmapMethodHandler = async (ctx, args) => {
	if (!hasLabelsCapability(ctx)) return UNKNOWN_METHOD;
	return labelChangesSince(ctx, args);
};

function labelError(error: unknown): JmapSetError {
	if (error instanceof LabelError) {
		if (error.code === "not_found") return { type: "notFound" };
		if (error.code === "too_many") return { type: "overQuota", description: error.message };
		if (error.code === "keyword_taken") return { type: "invalidProperties", properties: ["keyword"], description: error.message };
		if (error.code === "name_taken") return { type: "invalidProperties", properties: ["name"], description: error.message };
		const field = /color/i.test(error.message) ? "color" : /keyword/i.test(error.message) ? "keyword" : "name";
		return { type: "invalidProperties", properties: [field], description: error.message };
	}
	throw error;
}

function validSortOrder(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 2 ** 31 ? value : null;
}

function parseLabelKeyword(value: unknown): string | null {
	if (typeof value !== "string" || value.startsWith("$") || !isValidKeyword(value)) return null;
	return normalizeKeyword(value);
}

export const labelSet: JmapMethodHandler = async (ctx, args) => {
	if (!hasLabelsCapability(ctx)) return UNKNOWN_METHOD;
	const oldState = await getEmailState(ctx);
	if (args.ifInState && args.ifInState !== oldState) return { type: "stateMismatch" };
	const accessible = await listJmapMailboxes(ctx);
	const mailboxesById = new Map(accessible.map((mailbox) => [mailbox.id, mailbox]));
	const created = responseMap<unknown>();
	const notCreated = responseMap<unknown>();
	const updated = responseMap<null>();
	const notUpdated = responseMap<unknown>();
	const destroyed: string[] = [];
	const notDestroyed = responseMap<unknown>();

	for (const [creationId, value] of Object.entries((args.create ?? {}) as Record<string, Record<string, unknown>>)) {
		if (!isArgumentObject(value)) {
			notCreated[creationId] = { type: "invalidProperties" };
			continue;
		}
		const unknown = Object.keys(value).filter((key) => !["mailboxId", "name", "color", "keyword", "sortOrder"].includes(key));
		if (unknown.length) {
			notCreated[creationId] = { type: "invalidProperties", properties: unknown };
			continue;
		}
		const requestedMailbox = typeof value.mailboxId === "string" ? mailboxesById.get(value.mailboxId) : undefined;
		const mailbox = value.mailboxId !== undefined ? requestedMailbox : accessible.find((item) => item.isPrimary) ?? accessible[0];
		if (!mailbox) {
			notCreated[creationId] = { type: "invalidProperties", properties: ["mailboxId"], description: "Choose an accessible mailbox" };
			continue;
		}
		if (mailbox.permission !== "full_access") {
			notCreated[creationId] = { type: "forbidden" };
			continue;
		}
		if (typeof value.name !== "string" || !value.name.trim() || value.name.trim().length > 80) {
			notCreated[creationId] = { type: "invalidProperties", properties: ["name"] };
			continue;
		}
		if (value.keyword !== undefined) {
			const keyword = parseLabelKeyword(value.keyword);
			if (!keyword) {
				notCreated[creationId] = { type: "invalidProperties", properties: ["keyword"] };
				continue;
			}
		}
		let sortOrder: number | undefined;
		if (value.sortOrder !== undefined) {
			const parsed = validSortOrder(value.sortOrder);
			if (parsed === null) {
				notCreated[creationId] = { type: "invalidProperties", properties: ["sortOrder"] };
				continue;
			}
			sortOrder = parsed;
		}
		try {
			const keyword = value.keyword === undefined ? undefined : parseLabelKeyword(value.keyword)!;
			let label = await createLabel(ctx.db, {
				mailboxId: mailbox.id,
				userId: mailbox.userId,
				name: value.name.trim(),
				...(typeof value.color === "string" ? { color: value.color } : {}),
				...(keyword ? { keyword } : {}),
			});
			if (sortOrder !== undefined) label = await updateLabel(ctx.db, label.id, { sortOrder });
			ctx.createdIds[creationId] = label.id;
			created[creationId] = labelObject({ ...label, keyword: label.keyword.toLowerCase() });
		} catch (error) {
			notCreated[creationId] = labelError(error);
		}
	}

	for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Record<string, unknown>>)) {
		if (!isArgumentObject(patch)) {
			notUpdated[id] = { type: "invalidProperties" };
			continue;
		}
		const label = await findAccessibleLabel(ctx, id);
		if (!label) {
			notUpdated[id] = { type: "notFound" };
			continue;
		}
		const mailbox = mailboxesById.get(label.mailboxId);
		if (!mailbox || mailbox.permission !== "full_access") {
			notUpdated[id] = { type: "forbidden" };
			continue;
		}
		const keys = Object.keys(patch);
		const unknown = keys.filter((key) => !["id", "name", "color", "keyword", "sortOrder"].includes(key));
		if (unknown.length) {
			notUpdated[id] = { type: "invalidProperties", properties: unknown };
			continue;
		}
		const changes: { name?: string; color?: string; keyword?: string; sortOrder?: number } = {};
		if (patch.id !== undefined && patch.id !== id) {
			notUpdated[id] = { type: "invalidProperties", properties: ["id"] };
			continue;
		}
		if (patch.name !== undefined) {
			if (typeof patch.name !== "string" || !patch.name.trim() || patch.name.trim().length > 80) {
				notUpdated[id] = { type: "invalidProperties", properties: ["name"] };
				continue;
			}
			changes.name = patch.name.trim();
		}
		if (patch.color !== undefined) {
			if (typeof patch.color !== "string") {
				notUpdated[id] = { type: "invalidProperties", properties: ["color"] };
				continue;
			}
			changes.color = patch.color;
		}
		if (patch.keyword !== undefined) {
			const keyword = parseLabelKeyword(patch.keyword);
			if (!keyword) {
				notUpdated[id] = { type: "invalidProperties", properties: ["keyword"] };
				continue;
			}
			changes.keyword = keyword;
		}
		if (patch.sortOrder !== undefined) {
			const sortOrder = validSortOrder(patch.sortOrder);
			if (sortOrder === null) {
				notUpdated[id] = { type: "invalidProperties", properties: ["sortOrder"] };
				continue;
			}
			changes.sortOrder = sortOrder;
		}
		try {
			await updateLabel(ctx.db, id, changes);
			updated[id] = null;
		} catch (error) {
			notUpdated[id] = labelError(error);
		}
	}

	for (const id of (args.destroy ?? []) as string[]) {
		const label = await findAccessibleLabel(ctx, id);
		if (!label) {
			notDestroyed[id] = { type: "notFound" };
			continue;
		}
		const mailbox = mailboxesById.get(label.mailboxId);
		if (!mailbox || mailbox.permission !== "full_access") {
			notDestroyed[id] = { type: "forbidden" };
			continue;
		}
		try {
			await deleteLabel(ctx.db, id);
			destroyed.push(id);
		} catch (error) {
			notDestroyed[id] = labelError(error);
		}
	}

	return {
		accountId: ctx.accountId,
		oldState,
		newState: await getEmailState(ctx),
		created: { ...created },
		updated: { ...updated },
		destroyed,
		notCreated: { ...notCreated },
		notUpdated: { ...notUpdated },
		notDestroyed: { ...notDestroyed },
	};
};
