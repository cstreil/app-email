import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const outDir = mkdtempSync(join(tmpdir(), "mailflare-bulk-folder-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: [join(root, "extensions/plugin-app-email/src/routes/messages/bulk/utils.ts")],
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
});
const { canMoveToFolder } = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

test("a bulk folder move takes mail from the folder's own mailbox, but never unsent mail", () => {
	for (const status of ["received", "sent", "archived", "spam", "trash"]) {
		assert.equal(canMoveToFolder({ mailboxId: "A", status }, "A"), true, status);
	}
	for (const status of ["draft", "template", "queued", "failed"]) {
		assert.equal(canMoveToFolder({ mailboxId: "A", status }, "A"), false, status);
	}
	assert.equal(canMoveToFolder({ mailboxId: "A", status: "trash", privateDraft: true }, "A"), false, "never-sent drafts stay out");
	assert.equal(canMoveToFolder({ mailboxId: "B", status: "received" }, "A"), false);
	assert.equal(canMoveToFolder({ mailboxId: null, status: "received" }, "A"), false);
});
