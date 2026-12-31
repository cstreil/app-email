/** Left menu pages that show their own `in:` in the search box. The Inbox shows none. */
const TABS = ["promotions", "starred", "snoozed", "sent", "scheduled", "drafts", "archived", "spam", "trash"];

export type MailRouteScope = {
	folder: "inbox" | "promotions" | "starred" | "snoozed" | "sent" | "scheduled" | "drafts" | "archived" | "spam" | "trash";
	titleKey: string;
	hrefPrefix: string;
	folderId?: string;
	labelId?: string;
	anyFolder?: boolean;
};

const FOLDER_TITLES: Record<string, string> = {
	inbox: "navigation.inbox",
	promotions: "navigation.promotions",
	starred: "navigation.starred",
	snoozed: "navigation.snoozed",
	sent: "navigation.sent",
	scheduled: "navigation.scheduled",
	drafts: "navigation.drafts",
	archived: "navigation.archived",
	spam: "navigation.spam",
	trash: "navigation.trash",
};

/** The folder, label and address prefix of a mail route; shared by the header and the search panel. */
export function mailRouteScope(pathname: string): MailRouteScope {
	const [, first = "inbox", second = ""] = pathname.split("/");
	if (first === "labels") {
		return {
			folder: "inbox",
			titleKey: "navigation.labels",
			hrefPrefix: `/labels/${second}`,
			labelId: second,
			anyFolder: true,
		};
	}
	if (first === "folders") {
		return {
			folder: "inbox",
			titleKey: "navigation.folders",
			hrefPrefix: `/folders/${second}`,
			folderId: second,
			anyFolder: true,
		};
	}
	const folder = (first in FOLDER_TITLES ? first : "inbox") as MailRouteScope["folder"];
	return { folder, titleKey: FOLDER_TITLES[folder], hrefPrefix: `/${folder}` };
}

export function slugify(name: string): string {
	return name.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
}

export function labelIdFromPath(pathname: string): string | undefined {
	const [, first, second] = pathname.split("/");
	return first === "labels" || first === "folders" ? second : undefined;
}

export function searchScope(pathname: string, labelName?: string): string {
	const first = pathname.split("/")[1] ?? "";
	if (TABS.includes(first)) return `in:${first}`;
	const slug = labelName ? slugify(labelName) : "";
	return slug ? `in:label/${slug}` : "";
}

/** The typed words alone: the open page already limits the list, so `in:` is not sent. */
export function stripScope(input: string): string {
	return input.replace(/(^|\s)in:\S*/gi, " ").trim();
}

export function withScope(scope: string, words: string): string {
	return scope ? `${scope} ${words}` : words;
}
