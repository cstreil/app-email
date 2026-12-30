import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const temp = mkdtempSync(join(tmpdir(), "mailflare-recent-searches-"));
after(() => rmSync(temp, { recursive: true, force: true }));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://mail.example/inbox" });
globalThis.window = dom.window;
globalThis.localStorage = dom.window.localStorage;
globalThis.Event = dom.window.Event;
globalThis.CustomEvent = dom.window.CustomEvent;

await build({
	entryPoints: ["extensions/plugin-app-email/src/system/components/mail-search/mail-search-recent.ts"],
	outfile: join(temp, "recent.mjs"),
	bundle: true,
	format: "esm",
	platform: "browser",
	packages: "external",
	plugins: [{
		name: "auth-stub",
		setup(build) {
			build.onResolve({ filter: /^@mailflare\/plugin-sdk\/host\/lib\/auth\/client$/ }, () => ({ path: join(temp, "auth-stub.mjs"), namespace: "stub" }));
			build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: 'export const AUTH_SESSION_CHANGED_EVENT = "mailflare:auth-session-changed";', loader: "js" }));
		},
	}],
	logLevel: "silent",
});
const recent = await import(pathToFileURL(join(temp, "recent.mjs")).href);

test("recent searches stay per account, newest first, without duplicates", () => {
	localStorage.clear();
	recent.addRecentSearch("user-a", "invoice");
	recent.addRecentSearch("user-a", "anna weber");
	recent.addRecentSearch("user-a", "INVOICE");
	recent.addRecentSearch("user-b", "trip");
	assert.deepEqual(recent.readRecentSearches("user-a"), ["INVOICE", "anna weber"]);
	assert.deepEqual(recent.readRecentSearches("user-b"), ["trip"]);
});

test("at most eight recent searches are kept, removable and clearable", () => {
	localStorage.clear();
	for (let index = 1; index <= 10; index += 1) recent.addRecentSearch("user-a", `query ${index}`);
	const stored = recent.readRecentSearches("user-a");
	assert.equal(stored.length, 8);
	assert.equal(stored[0], "query 10");
	assert.equal(stored.at(-1), "query 3");
	assert.deepEqual(recent.removeRecentSearch("user-a", "query 10"), ["query 9", "query 8", "query 7", "query 6", "query 5", "query 4", "query 3"]);
	assert.deepEqual(recent.clearRecentSearches("user-a"), []);
	assert.deepEqual(recent.readRecentSearches("user-a"), []);
});

test("signing out clears the history of every account", () => {
	localStorage.clear();
	recent.addRecentSearch("user-a", "invoice");
	recent.addRecentSearch("user-b", "trip");
	window.dispatchEvent(new CustomEvent("mailflare:auth-session-changed", { detail: { authenticated: true } }));
	assert.deepEqual(recent.readRecentSearches("user-a"), ["invoice"], "a sign-in event keeps history");
	window.dispatchEvent(new CustomEvent("mailflare:auth-session-changed", { detail: { authenticated: false } }));
	assert.deepEqual(recent.readRecentSearches("user-a"), []);
	assert.deepEqual(recent.readRecentSearches("user-b"), []);
	assert.deepEqual(Object.keys(localStorage).filter((key) => key.includes("recent-searches")), []);
});
