import { CAPABILITY_LABELS, CAPABILITY_LABELS_DEPRECATED, LIMITS } from "./constants";
import { invalidArguments } from "./errors";
import { labelChangesSince } from "./changes";
import { listAccessibleLabels, labelObject, findAccessibleLabel } from "./labels";
import { listJmapMailboxes } from "./access";
import { getEmailState, getLabelState } from "./state";
import { isArgumentObject, responseMap } from "./request-utils";
import { isValidKeyword, normalizeKeyword } from "./keywords";
import { createLabel, deleteLabel, LabelError, updateLabel } from "@mailflare/plugin-sdk/host/lib/labels/service";
import type { JmapContext, JmapMethodHandler, JmapSetError } from "./types";

const UNKNOWN_METHOD = { type: "unknownMethod", description: `This method needs the ${CAPABILITY_LABELS} capability` };

function hasLabelsCapability(ctx: JmapContext): boolean {
	return !!ctx.using?.some((capability) => capability === CAPABILITY_LABELS || capability === CAPABILITY_LABELS_DEPRECATED);
}

const LABEL_PROPERTIES = new Set(["id", "mailboxId", "name", "color", "keyword", "sortOrder"]);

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
	if (ids && ids.length > LIMITS.maxObjectsInGet) return { type: "requestTooLarge" };
	const properties = args.properties;
	const all = await listAccessibleLabels(ctx);
	const wanted = ids ? all.filter((label) => ids.includes(label.id)) : all;
	const found = new Set(wanted.map((label) => label.id));
	return {
		accountId: ctx.accountId,
		state: await getLabelState(ctx),
		list: wanted.map((label) => pickLabel(labelObject(label), properties)),
		notFound: ids ? ids.filter((id) => !found.has(id)) : [],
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
