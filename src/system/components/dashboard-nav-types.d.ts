export type CustomFolder = {
	id: string;
	mailboxId: string;
	name: string;
	color: string;
	parentId: string | null;
	sortOrder: number;
};

export type CustomLabel = {
	id: string;
	mailboxId: string;
	name: string;
	color: string;
	keyword?: string;
	sortOrder: number;
};
