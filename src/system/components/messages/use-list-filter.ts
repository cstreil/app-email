"use client";

import { useCallback } from "react";
import * as navigation from "next/navigation";
import type { MessageListFilter } from "@mailflare/plugin-sdk/host/hooks/types";

export type ListFilter = MessageListFilter;

const EMPTY_PARAMS = new URLSearchParams();
// Test harnesses stub next/navigation without useSearchParams; the URL then has no filter.
const useSearchParamsSafe = typeof navigation.useSearchParams === "function" ? navigation.useSearchParams : () => EMPTY_PARAMS;

export function readListFilter(value: URLSearchParams | string | null | undefined): ListFilter {
	const params = typeof value === "string" ? new URLSearchParams(value) : value;
	const raw = params?.get("filter");
	return raw === "unread" || raw === "starred" ? raw : "all";
}

export function withListFilter(href: string, filter: ListFilter): string {
	if (filter === "all") return href;
	const separator = href.includes("?") ? "&" : "?";
	return `${href}${separator}filter=${filter}`;
}

/** The Alle / Ungelesen / Markiert filter lives in the address, so reload and the browser's back keep it. */
export function useListFilter() {
	const searchParams = useSearchParamsSafe();
	const pathname = navigation.usePathname();
	const router = navigation.useRouter();
	const filter = readListFilter(searchParams);
	const setFilter = useCallback((next: ListFilter) => {
		const params = new URLSearchParams(searchParams.toString());
		if (next === "all") params.delete("filter");
		else params.set("filter", next);
		const query = params.toString();
		router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
	}, [pathname, router, searchParams]);
	return { filter, setFilter };
}
