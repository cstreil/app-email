import type { JmapAreaAdapter, JmapAreaContext } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { loadJmapArea } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import type { JmapContext } from "./types";

const AREAS = ["contacts", "calendars"] as const;

/** The area adapters whose apps are built and on. A failing area is absent, never an error for mail or the session. */
export async function loadJmapAreas(ctx: JmapContext): Promise<JmapAreaAdapter[]> {
	const results = await Promise.allSettled(AREAS.map((area) => loadJmapArea(ctx.env, area, ctx.auth.user)));
	const adapters: JmapAreaAdapter[] = [];
	for (const result of results) {
		if (result.status === "fulfilled") {
			if (result.value) adapters.push(result.value);
		} else console.error("JMAP area failed to load", result.reason);
	}
	return adapters;
}

/** The context an area method or hook sees. `userId` is always the JMAP account's own user. */
export function areaContext(
	ctx: JmapContext,
	adapter: JmapAreaAdapter,
	memo: Record<string, unknown> | null,
	db = ctx.db,
): JmapAreaContext {
	void adapter;
	return {
		env: ctx.env,
		db,
		auth: ctx.auth,
		accountId: ctx.accountId,
		userId: ctx.accountId,
		origin: ctx.origin,
		using: ctx.using ?? [],
		createdIds: ctx.createdIds,
		memo,
	};
}
