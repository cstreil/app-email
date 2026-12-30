"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, ArrowRight } from "@mailflare/plugin-sdk/host/components/icons";
import { authFetch } from "@mailflare/plugin-sdk/host/lib/auth/client";
import { useCurrentUser } from "@mailflare/plugin-sdk/host/hooks/use-current-user";
import { useLanguage } from "@mailflare/plugin-sdk/host/components/language-provider";

type CheckedDomain = { id: string; hostname: string; dnsSkipped?: boolean; dnsReady?: boolean | null; dnsCheckIgnored?: boolean };

async function fetchCheckedDomains(): Promise<CheckedDomain[] | null> {
	try {
		const res = await authFetch("/api/domains?dnsStatus=true", { redirectOnUnauthorized: false });
		if (!res.ok) return null;
		return ((await res.json()) as { domains?: CheckedDomain[] }).domains ?? [];
	} catch {
		// The banner is advisory; a failed read just hides it.
		return null;
	}
}

/** A failed lookup says nothing, so only a domain added with DNS skipped is still warned about then. */
const needsDns = (domain: CheckedDomain) => !domain.dnsCheckIgnored && (domain.dnsReady === false || (domain.dnsReady !== true && !!domain.dnsSkipped));

function patchDomain(id: string, body: { dnsSkipped: false; verify?: boolean }) {
	return authFetch(`/api/domains/${id}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

export function DnsSkippedBanner() {
	const { t } = useLanguage();
	const user = useCurrentUser();
	const [domains, setDomains] = useState<CheckedDomain[]>([]);
	const canManage = !!user && (user.isPrimaryAdmin || (user.role === "admin" && user.canManageDomains));

	const load = useCallback(async () => {
		const next = await fetchCheckedDomains();
		if (!next) return;
		// A domain added with DNS skipped becomes active once its DNS is in place.
		if (canManage) {
			await Promise.allSettled(
				next.filter((domain) => domain.dnsSkipped && domain.dnsReady === true).map((domain) => patchDomain(domain.id, { dnsSkipped: false })),
			);
		}
		setDomains(next.filter(needsDns));
	}, [canManage]);

	useEffect(() => {
		// eslint-disable-next-line react-hooks/set-state-in-effect -- state is set after the request resolves
		if (user) void load();
	}, [user, load]);

	if (domains.length === 0) return null;

	return (
		<div role="status" className="mx-3 mb-2 flex items-center gap-2 rounded-xl bg-field px-3 py-1.5 text-xs text-fg-secondary md:mx-0 md:me-4 md:mb-2 md:px-4 md:text-[13px]">
			<AlertTriangle className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
			<p className="min-w-0 flex-1 leading-[18px]">{t("dnsSkipped.warning", { domains: domains.map((domain) => domain.hostname).join(", ") })}</p>
			{canManage && (
				<Link href="/domains" className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 font-medium text-fg-secondary transition-colors hover:bg-surface-muted hover:text-fg">
					{t("dnsSkipped.review")}
					<ArrowRight className="h-3.5 w-3.5 rtl:rotate-180" aria-hidden="true" />
				</Link>
			)}
		</div>
	);
}
