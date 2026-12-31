"use client";

import { useEffect, useState } from "react";
import { getClientSessionToken } from "@mailflare/plugin-sdk/host/lib/auth/client";
import { fetchFolders, type MailFolder } from "../../lib/folders/client";
import { fetchLabels, type MailLabel } from "../../lib/labels/client";

/** The folders of a mailbox (flat rows with parentId and sortOrder), reloaded when folders change. */
export function useMailboxFolders(mailboxId: string | undefined): MailFolder[] {
	const [fetched, setFetched] = useState<{ mailboxId: string; sessionToken: string | null; folders: MailFolder[] } | null>(null);

	useEffect(() => {
		if (!mailboxId) return;
		let cancelled = false;
		const load = () => {
			fetchFolders(mailboxId)
				.then((folders) => {
					if (!cancelled) setFetched({ mailboxId, sessionToken: getClientSessionToken(), folders });
				})
				.catch(() => undefined);
		};
		load();
		window.addEventListener("mailflare:folders-changed", load);
		return () => {
			cancelled = true;
			window.removeEventListener("mailflare:folders-changed", load);
		};
	}, [mailboxId]);

	if (!mailboxId) return [];
	return fetched?.mailboxId === mailboxId && fetched.sessionToken === getClientSessionToken() ? fetched.folders : [];
}

/** The labels of a mailbox, reloaded when labels change. */
export function useMailboxLabels(mailboxId: string | undefined): MailLabel[] {
	const [fetched, setFetched] = useState<{ mailboxId: string; sessionToken: string | null; labels: MailLabel[] } | null>(null);

	useEffect(() => {
		if (!mailboxId) return;
		let cancelled = false;
		const load = () => {
			fetchLabels(mailboxId)
				.then((labels) => {
					if (!cancelled) setFetched({ mailboxId, sessionToken: getClientSessionToken(), labels });
				})
				.catch(() => undefined);
		};
		load();
		window.addEventListener("mailflare:folders-changed", load);
		return () => {
			cancelled = true;
			window.removeEventListener("mailflare:folders-changed", load);
		};
	}, [mailboxId]);

	if (!mailboxId) return [];
	return fetched?.mailboxId === mailboxId && fetched.sessionToken === getClientSessionToken() ? fetched.labels : [];
}
