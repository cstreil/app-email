import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-reader-position-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `export { getMessageDetailNavigationState } from "./extensions/plugin-app-email/src/system/components/messages/message-detail-navigation-utils.ts";
export { getAttachmentMark } from "./extensions/plugin-app-email/src/system/components/message-attachment-card-utils.ts";`,
		resolveDir: root,
		sourcefile: "reader-position-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
});
const { getMessageDetailNavigationState, getAttachmentMark } = await import(pathToFileURL(join(directory, "entry.mjs")).href);

test("the reader arrows keep the list's order, never unread first", () => {
	const entries = [
		{ id: "a", unread: false },
		{ id: "b", unread: true },
		{ id: "c", unread: false },
		{ id: "d", unread: true },
	];
	const reading = getMessageDetailNavigationState(entries, "c");
	assert.equal(reading.position, 3);
	assert.equal(reading.total, 4);
	assert.equal(reading.previousId, "b");
	assert.equal(reading.nextId, "d");
	assert.equal(reading.unreadOrder, 0);
	assert.equal(reading.totalUnread, 2);

	const shifted = getMessageDetailNavigationState(entries, "c", { startPosition: 9, total: 20 });
	assert.equal(shifted.position, 11, "a window keeps the message's place in the whole list");
	assert.equal(shifted.total, 20);
});

test("a message outside the loaded window reports no position", () => {
	const state = getMessageDetailNavigationState([{ id: "a", unread: false }], "missing");
	assert.equal(state.position, 0);
	assert.equal(state.total, 1);
	assert.equal(state.previousId, null);
	assert.equal(state.nextId, null);
});

test("attachment tiles label files by their type mark", () => {
	assert.equal(getAttachmentMark({ filename: "Reservierung-Neustadt.pdf", type: "application/pdf" }), "PDF");
	assert.equal(getAttachmentMark({ filename: "Dresden.PNG", type: "image/png" }), "PNG");
	assert.equal(getAttachmentMark({ filename: "backup.tar.gz", type: "application/gzip" }), "GZ");
	assert.equal(getAttachmentMark({ filename: "scan", type: "application/pdf" }), "PDF");
	assert.equal(getAttachmentMark({ filename: "readme", type: "text/plain" }), "TXT");
	assert.equal(getAttachmentMark({ filename: "unknown", type: "" }), "FILE");
});
