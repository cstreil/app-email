import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const dir = mkdtempSync(join(tmpdir(), "mailflare-invite-address-"));
after(() => rmSync(dir, { recursive: true, force: true }));
await build({
	entryPoints: { rules: join(root, "src/lib/calendar/invite-rules.ts") },
	outdir: dir, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", logLevel: "silent",
	alias: { "@": join(root, "src") },
});
const { singleCalendarAddress } = await import(pathToFileURL(join(dir, "rules.mjs")).href);

test("reply recipient takes one plain mailto address only", () => {
	assert.equal(singleCalendarAddress("organizer@example.com"), "organizer@example.com");
	assert.equal(singleCalendarAddress("mailto:2_abcdefghijklmnopqrstuvwxyz0123456789@imip.me.com"), "2_abcdefghijklmnopqrstuvwxyz0123456789@imip.me.com");
	for (const bad of ["a@evil.com, b@example.com", "a@x.com;b@y.com", "Organizer <o@example.com>", "a@b@c.com", "a@b.com\nbcc:c@d.com", "\"a@b.com\"@example.com", "(a@b.com)", "a\\@b.com", "", null, undefined]) {
		assert.equal(singleCalendarAddress(bad), null, String(bad));
	}
});

test("the route replies to the ORGANIZER only and has no sender fallback", () => {
	const source = readFileSync(join(root, "extensions/plugin-app-email/src/routes/messages/[messageId]/invite/route.ts"), "utf8");
	assert.match(source, /const replyTo = singleCalendarAddress\(invite\.organizer\);/);
	assert.match(source, /to: \[replyTo\]/);
	assert.doesNotMatch(source, /message\.replyTo/);
	assert.doesNotMatch(source, /domainOf\(organizer\)/);
});
