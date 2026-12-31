import { jmapOrigin } from "@mailflare/plugin-sdk/host/lib/email/jmap-shared";
import { CAPABILITY_CORE, CAPABILITY_LABELS, CAPABILITY_LABELS_DEPRECATED, CAPABILITY_MAIL, CAPABILITY_SERVER, CAPABILITY_SUBMISSION, LIMITS } from "./constants";
import type { JmapContext } from "./types";
import { EMAIL_APP_VERSION } from "../version";

export { jmapOrigin, jmapSessionUrl } from "@mailflare/plugin-sdk/host/lib/email/jmap-shared";

/** The Session object (RFC 8620 §2). One account per API key: the key's user. */
export function buildSession(ctx: JmapContext, sessionState: string) {
	const base = `${ctx.origin}/jmap`;
	return {
		capabilities: {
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
		},
		accounts: {
			[ctx.accountId]: {
				name: ctx.auth.email,
				isPersonal: true,
				isReadOnly: false,
				accountCapabilities: {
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
				},
			},
		},
		primaryAccounts: {
			[CAPABILITY_MAIL]: ctx.accountId,
			[CAPABILITY_SUBMISSION]: ctx.accountId,
			[CAPABILITY_LABELS]: ctx.accountId,
			[CAPABILITY_LABELS_DEPRECATED]: ctx.accountId,
		},
		username: ctx.auth.email,
		apiUrl: `${base}/api`,
		downloadUrl: `${base}/download/{accountId}/{blobId}/{name}?type={type}`,
		uploadUrl: `${base}/upload/{accountId}`,
		eventSourceUrl: `${base}/eventsource?types={types}&closeafter={closeafter}&ping={ping}`,
		state: sessionState,
	};
}
