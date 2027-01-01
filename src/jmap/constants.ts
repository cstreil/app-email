export const CAPABILITY_CORE = "urn:ietf:params:jmap:core";
export const CAPABILITY_MAIL = "urn:ietf:params:jmap:mail";
export const CAPABILITY_SUBMISSION = "urn:ietf:params:jmap:submission";
export const CAPABILITY_SERVER = "https://hyprflare.app/jmap/server";
export const CAPABILITY_LABELS = "https://hyprflare.app/jmap/labels";
/** Calendar area's vendor capability (inviteStatus and unconfirmed answers). */
export const CAPABILITY_CALENDARS = "https://hyprflare.app/jmap/calendars";
/** Deprecated former name of CAPABILITY_LABELS; still advertised and accepted with the same meaning. */
export const CAPABILITY_LABELS_DEPRECATED = "https://streil.me/jmap/labels";

export const LIMITS = {
	// A Vercel function refuses request bodies over 4.5 MB, and JMAP clients upload straight to the app.
	maxSizeUpload: process.env.MAILFLARE_RUNTIME === "vercel" ? 4 * 1024 * 1024 : 10 * 1024 * 1024,
	maxSizeRequest: 10 * 1024 * 1024,
	maxCallsInRequest: 32,
	maxObjectsInGet: 200,
	maxObjectsInSet: 100,
	maxSizeAttachmentsPerEmail: 20 * 1024 * 1024,
	/** Email/query never returns more than this many ids per call. */
	maxQueryLimit: 250,
	/** Mailboxes form an 11 level tree: the account mailbox, then at most 10 folder levels. */
	maxMailboxDepth: 11,
	/** A message is in exactly one mailbox. */
	maxMailboxesPerEmail: 1,
	/** Keywords (system keywords and label keywords together) on one message. */
	maxKeywordsPerEmail: 100,
	/** RFC 8621 keywords are 1-255 printable ASCII characters. */
	maxKeywordLength: 255,
};

export const KEYWORD_SEEN = "$seen";
export const KEYWORD_FLAGGED = "$flagged";
export const KEYWORD_DRAFT = "$draft";
export const KEYWORD_ANSWERED = "$answered";
export const KEYWORD_FORWARDED = "$forwarded";
/** Read-only: set while the message is in Promotions. Clients cannot write it; the Inbox mailbox is unchanged in every mode. */
export const KEYWORD_PROMOTION = "$promotion";
