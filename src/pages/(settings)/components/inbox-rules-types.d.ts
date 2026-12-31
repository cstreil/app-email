export type RuleFolder = {
	id: string;
	name: string;
	parentId?: string | null;
	color?: string;
	sortOrder?: number;
};

export type RuleLabel = {
	id: string;
	name: string;
	color: string;
};

export type InboxRule = {
	id: string;
	pattern: string;
	matchField: "email" | "content" | "title" | "mail_type";
	matchOperator: "contains" | "exact";
	matchValue: string;
	action: "store" | "forward" | "reject" | "spam" | "trash";
	folderId: string | null;
	/** Labels a store rule adds; may be set together with folderId. */
	labelIds?: string[];
	enabled?: boolean;
	forwardTo: string | null;
	keepCopy: boolean;
	priority: number;
};

export type InboxRuleInput = {
	mailboxId: string;
	matchField: "email" | "content" | "title" | "mail_type";
	matchOperator: "contains" | "exact";
	matchValue: string;
	destination: string;
	/** Labels to add; may be set together with a folder destination. */
	labelIds?: string[];
	forwardTo?: string;
	keepCopy?: boolean;
	priority: number;
	/** Step-up grant, sent when the server asks to confirm a forward to an outside address. */
	stepUpToken?: string;
};

export type InboxRulesResponse = {
	rules: InboxRule[];
	error?: string;
};

export type RuleFoldersResponse = {
	folders: RuleFolder[];
	error?: string;
};

export type RuleLabelsResponse = {
	labels: RuleLabel[];
	error?: string;
};
