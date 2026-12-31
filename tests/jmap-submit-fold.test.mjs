import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "../../../tests/helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("jmap-submit-fold", `
	export { processRequest } from "./extensions/plugin-app-email/src/jmap/processor.ts";
	export { storeUpload } from "./extensions/plugin-app-email/src/jmap/blobs.ts";
	export { resetStateCache } from "./extensions/plugin-app-email/src/jmap/state-cache.ts";
	export { FileBucket } from "./server/runtime/file-bucket.ts";
	export { loadMessageAttachmentRefs } from "./src/lib/email/attachments.ts";
	export { processOutboundQueue } from "./src/lib/email/send.ts";
	export { GET as downloadSharedFile } from "./extensions/plugin-app-drive/src/routes/shared-files/[id]/route.ts";
	export { deleteMessageWithObjects } from "./src/lib/email/message-cleanup.ts";
`, {
	mocks: {
		"@/lib/cloudflare": "export function getEnv(){ return globalThis.__foldEnv; }",
		"@/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
	},
});

const TEAM = "mb-team";
const DRAFTS = `${TEAM}~drafts`;
const SENT = `${TEAM}~sent`;
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];

test("fold-in keeps large-file links, inline cid images, tracking and queued resends on the surviving Sent message", async (t) => {
	const { env, db, sqlite } = await newDatabase(t, sharedMailboxSeed("full_access"));
	sqlite.exec(`
		UPDATE domains SET sending_provider = 'cloudflare' WHERE id = 'domain-1';
		UPDATE app_settings SET outbound_direct_attach_mb = 1 WHERE id = 'default';
		CREATE TRIGGER test_tracking_row AFTER INSERT ON outbound_jobs BEGIN
			INSERT INTO message_tracking (token, message_id, open_count, created_at) VALUES ('tok_' || NEW.id, NEW.message_id, 0, 1);
		END;
	`);
	const bucketDir = mkdtempSync(join(tmpdir(), "mailflare-jmap-fold-"));
	env.BUCKET = new app.FileBucket(bucketDir);
	const sent = [];
	env.EMAIL = { send: async (message) => { sent.push(message); return { messageId: `<sent-${sent.length}@example.com>` }; } };
	env.APP_URL = "https://mail.example.com";
	globalThis.__foldEnv = env;
	t.after(() => {
		delete globalThis.__foldEnv;
		rmSync(bucketDir, { recursive: true, force: true });
	});
	const user = { id: "delegate", email: "delegate@example.com", role: "user", name: "Delegate" };
	const ctx = {
		env, db, accountId: "delegate", origin: "https://mail.example.com", createdIds: {}, memo: undefined,
		auth: { keyId: "key", keyKind: "app", userId: "delegate", email: "delegate@example.com", user, scopes: ["jmap"], mailboxIds: null },
	};
	const call = (methodCalls) => app.processRequest(ctx, { using: USING, methodCalls });
	const one = async (name, args) => (await call([[name, args, "c"]])).methodResponses[0][1];

	const small = new TextEncoder().encode("inline-logo-bytes").buffer;
	const big = new Uint8Array(1_500_000);
	for (let index = 0; index < big.length; index += 1) big[index] = index % 251;
	const inlineUpload = await app.storeUpload(ctx, small, "image/png", "logo.png");
	const bigUpload = await app.storeUpload(ctx, big.buffer, "application/pdf", "big.pdf");

	const created = await one("Email/set", { create: { d: {
		mailboxIds: { [DRAFTS]: true },
		from: [{ email: "team@example.com" }],
		to: [{ email: "carol@external.test" }],
		subject: "Fold attachments",
		bodyValues: { t: { value: "Hello" }, h: { value: '<p>Hello <img src="cid:logo@test"></p>' } },
		textBody: [{ partId: "t" }],
		htmlBody: [{ partId: "h" }],
		attachments: [
			{ blobId: inlineUpload.blobId, name: "logo.png", type: "image/png", disposition: "inline", cid: "logo@test" },
			{ blobId: bigUpload.blobId, name: "big.pdf", type: "application/pdf", disposition: "attachment" },
		],
	} } });
	const draftId = created.created?.d?.id;
	assert.ok(draftId, JSON.stringify(created));

	const submitted = await call([["EmailSubmission/set", {
		create: { s: { emailId: draftId, identityId: `${TEAM}~team@example.com` } },
		onSuccessUpdateEmail: { "#s": {
			[`mailboxIds/${DRAFTS}`]: false,
			[`mailboxIds/${SENT}`]: true,
			"keywords/$draft": null,
		} },
	}, "submit"]]);
	assert.equal(submitted.methodResponses.length, 2, JSON.stringify(submitted));
	const submissionId = submitted.methodResponses[0][1].created.s.id;
	assert.deepEqual(submitted.methodResponses[1][1].updated, { [draftId]: null });
	assert.equal(sent.length, 1);
	assert.equal(sent[0].attachments.length, 1);
	assert.equal(sent[0].attachments[0].disposition, "inline");
	assert.equal(sent[0].attachments[0].contentId, "logo@test");
	assert.match(sent[0].html, /\/api\/shared-files\//);

	// One row survives; its attachments are the sent rows, not the deleted sent copy's.
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages").get().n, 1);
	const row = sqlite.prepare("SELECT status, mailbox_id, text_body, html_body FROM messages WHERE id = ?").get(draftId);
	assert.equal(row.status, "sent");
	assert.equal(row.mailbox_id, TEAM);
	const attachments = sqlite.prepare("SELECT id, filename, content_type, disposition, content_id, message_id, r2_key FROM message_attachments WHERE message_id = ? ORDER BY filename").all(draftId);
	assert.deepEqual(attachments.map((item) => ({ name: item.filename, message: item.message_id, disposition: item.disposition, cid: item.content_id })), [
		{ name: "big.pdf", message: draftId, disposition: "attachment", cid: null },
		{ name: "logo.png", message: draftId, disposition: "inline", cid: "logo@test" },
	]);
	assert.match(row.html_body, /src="cid:logo@test"/);
	const inlineRow = attachments.find((item) => item.filename === "logo.png");
	assert.deepEqual(Buffer.from(await (await env.BUCKET.get(inlineRow.r2_key)).arrayBuffer()), Buffer.from(small));

	// The large attachment's shared link still points at the surviving attachment and downloads through the real handler.
	const linkId = row.html_body.match(/\/api\/shared-files\/([^"'\s<]+)/)?.[1];
	assert.ok(linkId, row.html_body);
	const link = sqlite.prepare(`
		SELECT l.id, l.attachment_id, a.message_id, a.filename
		FROM shared_attachment_links l JOIN message_attachments a ON a.id = l.attachment_id
	`).all();
	assert.deepEqual(link.map((item) => ({ id: item.id, message: item.message_id, filename: item.filename })), [{ id: linkId, message: draftId, filename: "big.pdf" }]);
	const download = await app.downloadSharedFile(new Request(`https://mail.example.com/api/shared-files/${linkId}`), { params: Promise.resolve({ id: linkId }) });
	assert.equal(download.status, 200);
	assert.deepEqual(Buffer.from(await download.arrayBuffer()), Buffer.from(big));

	// The read-receipt token moved with the sent message.
	assert.equal(sqlite.prepare("SELECT message_id FROM message_tracking").get().message_id, draftId);

	// A queued/retried send of the surviving message still loads the moved attachments and the same link.
	sqlite.prepare("UPDATE outbound_jobs SET status = 'queued', scheduled_at = NULL WHERE id = ?").run(submissionId);
	await app.processOutboundQueue(env, { kind: "email.scheduled", jobId: submissionId, messageId: draftId, scheduledAt: new Date(Date.now() - 1000).toISOString() });
	assert.equal(sent.length, 2);
	assert.equal(sent[1].attachments.length, 1);
	assert.equal(sent[1].attachments[0].contentId, "logo@test");
	assert.ok(sent[1].html.includes(`/api/shared-files/${linkId}`));
	assert.equal((await app.downloadSharedFile(new Request(`https://mail.example.com/api/shared-files/${linkId}`), { params: Promise.resolve({ id: linkId }) })).status, 200);

	// The link and file live exactly as long as the Sent mail; deleting it removes both.
	const bigRow = attachments.find((item) => item.filename === "big.pdf");
	await app.deleteMessageWithObjects(env, db, draftId, null);
	assert.equal((await app.downloadSharedFile(new Request(`https://mail.example.com/api/shared-files/${linkId}`), { params: Promise.resolve({ id: linkId }) })).status, 404);
	assert.equal(await env.BUCKET.get(bigRow.r2_key), null);
});
