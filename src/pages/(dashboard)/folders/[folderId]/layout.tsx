"use client";

import { useParams } from "next/navigation";
import { MessageSplitLayout } from "../../../../system/components/messages/message-split-layout";
import { useFolderConfig } from "../../../../system/components/messages/use-custom-folder-config";

export default function FolderLayout({
	children,
}: {
	children: React.ReactNode;
}) {
	const params = useParams<{ folderId: string }>();
	const config = useFolderConfig(params.folderId);
	if (!config) return null;

	return <MessageSplitLayout config={config}>{children}</MessageSplitLayout>;
}
