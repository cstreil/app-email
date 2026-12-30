import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const dir = mkdtempSync(join(tmpdir(), "mailflare-attachment-download-risk-"));
after(() => rmSync(dir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `export { isAttachmentRiskCleared } from "./extensions/plugin-app-email/src/system/components/message-attachment-card-utils.ts";`,
		resolveDir: root,
		sourcefile: "attachment-risk-entry.ts",
	},
	outfile: join(dir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
});
const { isAttachmentRiskCleared } = await import(pathToFileURL(join(dir, "entry.mjs")).href);

const answer = (status, body) => async () => ({ ok: status >= 200 && status < 300, json: async () => body });

test("only an explicit ok answer clears an attachment for download", async () => {
	assert.equal(await isAttachmentRiskCleared(answer(200, { level: "ok" })), true);
	assert.equal(await isAttachmentRiskCleared(answer(200, { level: "warning" })), false);
	assert.equal(await isAttachmentRiskCleared(answer(200, { level: "blocked" })), false);
	assert.equal(await isAttachmentRiskCleared(answer(200, {})), false);
	assert.equal(await isAttachmentRiskCleared(answer(500, { level: "ok" })), false, "an error response is not a clearance");
	assert.equal(await isAttachmentRiskCleared(answer(409, { error: "flagged" })), false);
	assert.equal(await isAttachmentRiskCleared(async () => { throw new Error("offline"); }), false);
	assert.equal(await isAttachmentRiskCleared(async () => ({ ok: true, json: async () => { throw new Error("bad json"); } })), false);
});
