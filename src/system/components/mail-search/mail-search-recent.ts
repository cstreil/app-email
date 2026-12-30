import { AUTH_SESSION_CHANGED_EVENT } from "@mailflare/plugin-sdk/host/lib/auth/client";

export const MAX_RECENT_SEARCHES = 8;
export const RECENT_SEARCHES_CHANGED_EVENT = "mailflare:recent-searches-changed";
const KEY_PREFIX = "mailflare:recent-searches:";

function storageKey(userId: string): string {
	return `${KEY_PREFIX}${userId || "anonymous"}`;
}

function readRaw(key: string): string[] {
	try {
		const parsed = JSON.parse(localStorage.getItem(key) ?? "[]") as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, MAX_RECENT_SEARCHES);
	} catch {
		return [];
	}
}

function write(key: string, entries: string[]): void {
	try {
		if (entries.length === 0) localStorage.removeItem(key);
		else localStorage.setItem(key, JSON.stringify(entries));
	} catch {
		// Private windows have no storage; the list still works for this session.
	}
	if (typeof window !== "undefined") window.dispatchEvent(new Event(RECENT_SEARCHES_CHANGED_EVENT));
}

export function readRecentSearches(userId: string): string[] {
	if (typeof window === "undefined") return [];
	return readRaw(storageKey(userId));
}

export function addRecentSearch(userId: string, query: string): string[] {
	const clean = query.trim();
	if (!clean) return readRecentSearches(userId);
	const key = storageKey(userId);
	const lower = clean.toLowerCase();
	const next = [clean, ...readRaw(key).filter((item) => item.toLowerCase() !== lower)].slice(0, MAX_RECENT_SEARCHES);
	write(key, next);
	return next;
}

export function removeRecentSearch(userId: string, query: string): string[] {
	const key = storageKey(userId);
	const next = readRaw(key).filter((item) => item !== query);
	write(key, next);
	return next;
}

export function clearRecentSearches(userId: string): string[] {
	write(storageKey(userId), []);
	return [];
}

/** Signing out forgets every account's search history on this browser. */
export function clearAllRecentSearches(): void {
	if (typeof window === "undefined") return;
	try {
		const keys = Object.keys(localStorage).filter((key) => key.startsWith(KEY_PREFIX));
		for (const key of keys) localStorage.removeItem(key);
	} catch {
		// Nothing to clear when storage is unavailable.
	}
	window.dispatchEvent(new Event(RECENT_SEARCHES_CHANGED_EVENT));
}

if (typeof window !== "undefined") {
	window.addEventListener(AUTH_SESSION_CHANGED_EVENT, (event) => {
		const detail = (event as CustomEvent<{ authenticated?: boolean }>).detail;
		if (detail && detail.authenticated === false) clearAllRecentSearches();
	});
}
