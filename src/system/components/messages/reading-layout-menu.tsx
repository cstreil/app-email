"use client";

import { createContext, useContext, type ReactNode } from "react";
import { Info, List, MoreVerticalOutline } from "@mailflare/plugin-sdk/host/components/icons";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { Tooltip } from "@mailflare/plugin-sdk/host/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, SegmentedControl, Switch, ToolbarButton } from "@mailflare/plugin-sdk/host/design-system";
import { useReadingLayout, type ReadingLayout } from "@mailflare/plugin-sdk/host/components/messages/use-two-column-reading";
import { setPreviewMode, usePreviewMode } from "./preview-mode";

/** What the reader's header shows after its last button. Null keeps it in the list's header. */
export const ReaderHeaderEndContext = createContext<ReactNode>(null);

export function useReaderHeaderEnd() {
	return useContext(ReaderHeaderEndContext);
}

/** The mock-up's layout icons: two columns, two stacked panes and a one-line list. */
function ViewColumnsIcon() {
	return (
		<svg width="16" height="16" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
			<path d="M104,32H64A16,16,0,0,0,48,48V208a16,16,0,0,0,16,16h40a16,16,0,0,0,16-16V48A16,16,0,0,0,104,32Zm0,176H64V48h40ZM192,32H152a16,16,0,0,0-16,16V208a16,16,0,0,0,16,16h40a16,16,0,0,0,16-16V48A16,16,0,0,0,192,32Zm0,176H152V48h40Z" />
		</svg>
	);
}

function ViewSplitIcon() {
	return (
		<svg width="16" height="16" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
			<path d="M208,136H48a16,16,0,0,0-16,16v40a16,16,0,0,0,16,16H208a16,16,0,0,0,16-16V152A16,16,0,0,0,208,136Zm0,56H48V152H208v40Zm0-144H48A16,16,0,0,0,32,64v40a16,16,0,0,0,16,16H208a16,16,0,0,0,16-16V64A16,16,0,0,0,208,48Zm0,56H48V64H208v40Z" />
		</svg>
	);
}

/** The three reading layouts as one segmented switch in the list title line. */
export function ReadingLayoutSwitch() {
	const { t } = useLanguage();
	const [readingLayout, setReadingLayout] = useReadingLayout();
	return (
		<SegmentedControl<ReadingLayout>
			label={t("settings.reading.title")}
			value={readingLayout}
			onChange={setReadingLayout}
			options={[
				{ value: "columns", ariaLabel: t("settings.reading.columns"), icon: <ViewColumnsIcon /> },
				{ value: "split", ariaLabel: t("settings.reading.split"), icon: <ViewSplitIcon /> },
				{ value: "rows", ariaLabel: t("settings.reading.rows"), icon: <List size={16} aria-hidden="true" /> },
			]}
		/>
	);
}

/** Quick settings of the list/reader: preview mode. The reading layout itself sits beside the refresh button. */
export function ReadingLayoutMenu() {
	const { t } = useLanguage();
	const previewMode = usePreviewMode();
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<ToolbarButton label={t("common.quickSettings")} icon={<MoreVerticalOutline size={16} weight="fill" />} />
			</DropdownMenuTrigger>
			<DropdownMenuContent variant="raised" align="end">
				{/* The whole row toggles and the menu stays open; the switch only shows the state. */}
				<DropdownMenuItem
					role="menuitemcheckbox"
					aria-checked={previewMode}
					aria-description={t("list.previewModeHint")}
					onSelect={(event) => { event.preventDefault(); setPreviewMode(!previewMode); }}
				>
					<span>{t("list.previewMode")}</span>
					<Tooltip label={t("list.previewModeHint")}>
						<span className="flex text-fg-muted"><Info size={16} aria-hidden="true" /></span>
					</Tooltip>
					<Switch size="sm" checked={previewMode} onCheckedChange={() => undefined} tabIndex={-1} aria-hidden="true" className="pointer-events-none ml-auto" />
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
