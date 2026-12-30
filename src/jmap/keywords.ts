import { LIMITS } from "./constants";
import type { JmapSetError } from "./types";
import { unescapeJsonPointer } from "./request-utils";

/** RFC 8621 §4.1.1: keywords are case-insensitive printable ASCII without these characters. */
const FORBIDDEN_KEYWORD_CHARS = /[()\{\]%*"\\]/;

export function normalizeKeyword(raw: string): string {
	return raw.toLowerCase();
}

export function isValidKeyword(raw: unknown): raw is string {
	if (typeof raw !== "string" || raw.length < 1 || raw.length > LIMITS.maxKeywordLength) return false;
	for (let index = 0; index < raw.length; index += 1) {
		const code = raw.charCodeAt(index);
		if (code < 0x21 || code > 0x7e) return false;
	}
	return !FORBIDDEN_KEYWORD_CHARS.test(raw);
}

function parseKeywordMap(value: unknown): { present: boolean; keywords: string[] } | { error: JmapSetError } {
	if (value === undefined || value === null) return { present: false, keywords: [] };
	const entries: string[] = [];
	if (Array.isArray(value)) {
		for (const item of value) if (typeof item === "string") entries.push(item);
	} else if (typeof value === "object") {
		for (const [key, on] of Object.entries(value as Record<string, unknown>)) if (on) entries.push(key);
	} else {
		return { error: invalidKeywords("keywords must be an object of keyword to true") };
	}
	const seen = new Set<string>();
	for (const raw of entries) {
		if (!isValidKeyword(raw)) return { error: invalidKeywords(`Invalid keyword: ${raw}`) };
		seen.add(normalizeKeyword(raw));
	}
	return { present: true, keywords: [...seen].sort() };
}

function invalidKeywords(description: string): JmapSetError {
	return { type: "invalidProperties", properties: ["keywords"], description };
}

export type KeywordUpdate =
	| { whole: true; keywords: string[] }
	| { whole: false; changes: Array<{ keyword: string; on: boolean }> };

/**
 * Read the whole `keywords` property or `keywords/<keyword>` patch entries from
 * an Email/set update. System keywords are included in the list; callers split
 * them from label keywords.
 */
export function parseKeywordUpdate(patch: Record<string, unknown>): KeywordUpdate | { error: JmapSetError } | null {
	const hasWhole = Object.hasOwn(patch, "keywords");
	const patchKeys = Object.keys(patch).filter((key) => key.startsWith("keywords/"));
	if (hasWhole && patchKeys.length > 0) return { error: { type: "invalidPatch", description: "Do not set keywords and a keyword entry in one update" } };
	if (hasWhole) {
		const parsed = parseKeywordMap(patch.keywords);
		if ("error" in parsed) return { error: parsed.error };
		if (!parsed.present) return null;
		return { whole: true, keywords: parsed.keywords };
	}
	if (patchKeys.length === 0) return null;
	const changes: Array<{ keyword: string; on: boolean }> = [];
	for (const key of patchKeys) {
		const raw = unescapeJsonPointer(key.slice("keywords/".length));
		if (!isValidKeyword(raw)) return { error: invalidKeywords(`Invalid keyword: ${raw}`) };
		changes.push({ keyword: normalizeKeyword(raw), on: !!patch[key] });
	}
	return { whole: false, changes };
}

/** The keywords of a create or import object (`Keywords` property default {}). */
export function parseKeywordInput(value: unknown): { present: boolean; keywords: string[] } | { error: JmapSetError } {
	return parseKeywordMap(value);
}

/** Splits normalized keywords into the stored system flags and label keywords. */
export function splitKeywords(keywords: string[]) {
	const system = new Set(keywords.filter((keyword) => keyword.startsWith("$")));
	const labels = keywords.filter((keyword) => !keyword.startsWith("$"));
	return { system, labels };
}
