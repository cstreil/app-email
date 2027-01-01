"use client";

import { SettingRow } from "@mailflare/plugin-sdk/host/design-system";
import { Skeleton } from "@mailflare/plugin-sdk/host/components/ui/skeleton";
import { useState } from "react";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";
import { useOptionalShortcuts, useShortcutsEnabled } from "@mailflare/plugin-sdk/host/components/shortcuts";
import { Switch } from "@mailflare/plugin-sdk/host/components/ui/switch";

type ShortcutsPreference = Pick<NonNullable<ReturnType<typeof useOptionalShortcuts>>, "shortcutsEnabled" | "shortcutsPreferenceLoading" | "shortcutsPreferenceError" | "setShortcutsEnabled">;

export function InboxShortcutsSettings() {
	const shortcuts = useOptionalShortcuts();
	return shortcuts ? <ShortcutsSwitch {...shortcuts} /> : <StandaloneShortcutsSwitch />;
}

/** Settings also open from pages without shortcuts (Apps, Calls); there the preference is read here. */
function StandaloneShortcutsSwitch() {
	const { enabled, isLoading, error, setEnabled } = useShortcutsEnabled();
	return <ShortcutsSwitch shortcutsEnabled={enabled} shortcutsPreferenceLoading={isLoading} shortcutsPreferenceError={error} setShortcutsEnabled={setEnabled} />;
}

function ShortcutsSwitch({ shortcutsEnabled, shortcutsPreferenceLoading, shortcutsPreferenceError, setShortcutsEnabled }: ShortcutsPreference) {
	const { t } = useLanguage();
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);

	return (
		<div>
			<SettingRow label={t("settingsPage.inbox.shortcuts")} description={t("settings.shortcuts.description")}>
				{shortcutsPreferenceLoading ? <div className="flex md:justify-end"><Skeleton className="h-6 w-11 rounded-full" /></div> : <Switch
					checked={shortcutsEnabled}
					disabled={shortcutsPreferenceLoading || saving}
					onCheckedChange={(enabled) => {
						setSaving(true);
						setSaveError(null);
						void setShortcutsEnabled(enabled)
							.catch((error) => setSaveError(error instanceof Error ? error.message : t("settings.shortcuts.failed")))
							.finally(() => setSaving(false));
					}}
					aria-label={t("settings.shortcuts.enable")}
				/>}
			</SettingRow>
			{(saveError || shortcutsPreferenceError) && (
				<p role="alert" className="mt-2 text-sm text-red-600">{saveError || shortcutsPreferenceError}</p>
			)}
		</div>
	);
}
