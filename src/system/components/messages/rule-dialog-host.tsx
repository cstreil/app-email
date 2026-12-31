"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { InboxRuleDialog } from "@mailflare/plugin-sdk/host/components/settings/inbox-rule-dialog";

type RuleDialogRequest = { mailboxId: string; sender: string };

type RuleDialogHostValue = {
	openCreateRule: (request: RuleDialogRequest) => void;
};

const RuleDialogHostContext = createContext<RuleDialogHostValue | null>(null);

/** The single editor host in the mail layout, so menus and rows only open it instead of rendering their own copy. */
export function RuleDialogHostProvider({ children }: { children: ReactNode }) {
	const [state, setState] = useState<RuleDialogRequest & { open: boolean }>({ open: false, mailboxId: "", sender: "" });
	const openCreateRule = useCallback((request: RuleDialogRequest) => {
		setState({ ...request, open: true });
	}, []);
	const handleOpenChange = useCallback((open: boolean) => {
		setState((current) => ({ ...current, open }));
	}, []);
	const value = useMemo(() => ({ openCreateRule }), [openCreateRule]);

	return (
		<RuleDialogHostContext.Provider value={value}>
			{children}
			<InboxRuleDialog
				open={state.open}
				onOpenChange={handleOpenChange}
				mailboxId={state.mailboxId || undefined}
				initialSender={state.sender || undefined}
			/>
		</RuleDialogHostContext.Provider>
	);
}

export function useRuleDialogHost(): RuleDialogHostValue | null {
	return useContext(RuleDialogHostContext);
}
