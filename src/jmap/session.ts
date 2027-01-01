import { jmapOrigin } from "@mailflare/plugin-sdk/host/lib/email/jmap-shared";
import type { JmapAreaAdapter } from "@mailflare/plugin-sdk/host/lib/jmap/area";
import { CAPABILITY_CORE, CAPABILITY_LABELS, CAPABILITY_LABELS_DEPRECATED, CAPABILITY_MAIL, CAPABILITY_SERVER, CAPABILITY_SUBMISSION, LIMITS } from "./constants";
import { areaContext } from "./areas";
import { jmapAuthservId } from "./access";
import type { JmapContext } from "./types";
import { EMAIL_APP_VERSION } from "../version";

export { jmapOrigin, jmapSessionUrl } from "@mailflare/plugin-sdk/host/lib/email/jmap-shared";

/** Stable JSON for the session hash: object keys sorted, array order kept. */
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonical(record[key])]));
	}
	return value;
}

/** RFC 8620 §2: the Session state is a hash of the Session object without `state` itself. */
export async function sessionStateHash(content: Record<string, unknown>): Promise<string> {
	const bytes = new TextEncoder().encode(JSON.stringify(canonical(content)));
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sessionContent(
	ctx: JmapContext,
	visibleAreas: readonly JmapAreaAdapter[],
	knownCapabilities?: ReadonlyMap<JmapAreaAdapter, Record<string, unknown> | null>,
): Promise<Record<string, unknown>> {
	const base = `${ctx.origin}/jmap`;
	const capabilities: Record<string, unknown> = {
		[CAPABILITY_CORE]: {
			maxSizeUpload: LIMITS.maxSizeUpload,
			maxConcurrentUpload: 4,
			maxSizeRequest: LIMITS.maxSizeRequest,
			maxConcurrentRequests: 4,
			maxCallsInRequest: LIMITS.maxCallsInRequest,
			maxObjectsInGet: LIMITS.maxObjectsInGet,
			maxObjectsInSet: LIMITS.maxObjectsInSet,
			collationAlgorithms: ["i;ascii-casemap", "i;unicode-casemap"],
		},
		[CAPABILITY_SERVER]: { name: "Hyprflare", version: EMAIL_APP_VERSION },
		[CAPABILITY_MAIL]: {},
		[CAPABILITY_SUBMISSION]: {},
		[CAPABILITY_LABELS]: {},
		[CAPABILITY_LABELS_DEPRECATED]: {},
	};
	const accountCapabilities: Record<string, unknown> = {
		[CAPABILITY_MAIL]: {
			maxMailboxesPerEmail: LIMITS.maxMailboxesPerEmail,
			maxMailboxDepth: LIMITS.maxMailboxDepth,
			maxSizeMailboxName: 80,
			maxSizeAttachmentsPerEmail: LIMITS.maxSizeAttachmentsPerEmail,
			emailQuerySortOptions: ["receivedAt", "sentAt", "subject", "from", "to", "size", "hasKeyword", "allInThreadHaveKeyword", "someInThreadHaveKeyword"],
			mayCreateTopLevelMailbox: false,
		},
		[CAPABILITY_SUBMISSION]: {
			maxDelayedSend: 0,
			submissionExtensions: {},
		},
		[CAPABILITY_LABELS]: {},
		[CAPABILITY_LABELS_DEPRECATED]: {},
	};
	const primaryAccounts: Record<string, string> = {
		[CAPABILITY_MAIL]: ctx.accountId,
		[CAPABILITY_SUBMISSION]: ctx.accountId,
		[CAPABILITY_LABELS]: ctx.accountId,
		[CAPABILITY_LABELS_DEPRECATED]: ctx.accountId,
	};
	for (const area of visibleAreas ?? []) {
		try {
			const capability = knownCapabilities?.has(area)
				? knownCapabilities.get(area) ?? null
				: await area.accountCapability(areaContext(ctx, area, null));
			if (!capability || typeof area.capability !== "string" || !area.capability) continue;
			// A hidden area is left out of all three maps; its methods still answer accountNotSupportedByMethod.
			capabilities[area.capability] = area.sessionCapability ?? {};
			accountCapabilities[area.capability] = capability;
			primaryAccounts[area.capability] = ctx.accountId;
			for (const extra of area.extraCapabilities ?? []) {
				if (typeof extra.capability !== "string" || !extra.capability) continue;
				capabilities[extra.capability] = extra.sessionCapability ?? {};
				accountCapabilities[extra.capability] = extra.accountCapability ?? {};
				if (extra.primaryAccount) primaryAccounts[extra.capability] = ctx.accountId;
			}
		} catch (error) {
			console.error("JMAP area is not available for this session", error);
		}
	}
	try {
		const authservId = await jmapAuthservId(ctx);
		if (authservId) accountCapabilities[CAPABILITY_SERVER] = { authservId };
	} catch (error) {
		console.error("JMAP authservId is unavailable for this session", error);
	}
	return {
		capabilities,
		accounts: {
			[ctx.accountId]: {
				name: ctx.auth.email,
				isPersonal: true,
				isReadOnly: false,
				accountCapabilities,
			},
		},
		primaryAccounts,
		username: ctx.auth.email,
		apiUrl: `${base}/api`,
		downloadUrl: `${base}/download/{accountId}/{blobId}/{name}?type={type}`,
		uploadUrl: `${base}/upload/{accountId}`,
		eventSourceUrl: `${base}/eventsource?types={types}&closeafter={closeafter}&ping={ping}`,
	};
}

/**
 * The Session object (RFC 8620 §2). One account per API key: the key's user.
 * `state` is a hash of the Session content without it, so it changes only when
 * the session metadata (capabilities, accounts, URLs, authservId, version) does.
 */
export async function buildSession(
	ctx: JmapContext,
	_sessionState?: string,
	visibleAreas: readonly JmapAreaAdapter[] = [],
	knownCapabilities?: ReadonlyMap<JmapAreaAdapter, Record<string, unknown> | null>,
): Promise<Record<string, unknown>> {
	const content = await sessionContent(ctx, visibleAreas, knownCapabilities);
	return { ...content, state: await sessionStateHash(content) };
}
