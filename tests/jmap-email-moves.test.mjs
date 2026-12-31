import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "../../../tests/helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("jmap-email-moves", `
	export { emailChanges, emailGet, emailImport, emailQuery, emailSet } from "./extensions/plugin-app-email/src/jmap/emails.ts";
	export { mailboxGet, mailboxSet } from "./extensions/plugin-app-email/src/jmap/mailboxes.ts";
	export { processRequest } from "./extensions/plugin-app-email/src/jmap/processor.ts";
	export { storeUpload } from "./extensions/plugin-app-email/src/jmap/blobs.ts";
	export { FileBucket } from "./server/runtime/file-bucket.ts";
	export { applyMessageActionForUser, undoMessageActionForUser } from "./src/lib/messages/actions/service.ts";
	export { resetStateCache } from "./extensions/plugin-app-email/src/jmap/state-cache.ts";
`);
const triggers = readFileSync(new URL("../migrations/sqlite/0003_jmap_message_labels.sql", import.meta.url), "utf8").split("--> statement-breakpoint");

const TEAM = "mb-team";
const INBOX = `${TEAM}~inbox`;
const SENT = `${TEAM}~sent`;
const DRAFTS = `${TEAM}~drafts`;
const TRASH = `${TEAM}~trash`;
const F1 = `${TEAM}~f~f1`;
const F2 = `${TEAM}~f~f2`;

const messages = `
	INSERT INTO folders (id, user_id, mailbox_id, name, color, parent_id, sort_order, created_at) VALUES
		('f1', 'admin', 'mb-team', 'One', '#2563eb', NULL, 0, 1),
		('f2', 'admin', 'mb-team', 'Two', '#2563eb', NULL, 1, 1);
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, folder_id, read, private_draft, thread_id, created_at) VALUES
		('m-in', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Inbox', 'received', NULL, 0, 0, 't1', 2),
		('m-sent', 'admin', 'mb-team', 'outbound', 'team@example.com', 'x@example.net', 'Sent', 'sent', NULL, 1, 0, 't1', 3),
		('m-draft', 'delegate', 'mb-team', 'outbound', 'team@example.com', 'x@example.net', 'Draft', 'draft', NULL, 1, 1, NULL, 4),
		('m-queued', 'admin', 'mb-team', 'outbound', 'team@example.com', 'x@example.net', 'Queued', 'queued', NULL, 1, 0, NULL, 5),
		('m-trashed', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Trashed', 'trash', NULL, 0, 0, NULL, 6);
`;

async function setup(t, { permission = "full_access", extra = "", mailboxIds = null, user = "delegate" } = {}) {
	const { env, db, sqlite } = await newDatabase(t, sharedMailboxSeed(permission) + messages + extra);
	env.CF_TOKEN = "test-secret";
	for (const statement of triggers) if (statement.trim()) sqlite.exec(statement);
	const ctx = () => ({
		env, db, accountId: user, origin: "http://localhost", createdIds: {}, memo: undefined,
		auth: { userId: user, user: { id: user, email: `${user}@example.com`, role: "user" }, scopes: ["jmap"], mailboxIds },
	});
	const one = async (name, args) => {
		const response = await app.processRequest(ctx(), { using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: [[name, args, "c"]] });
		return response.methodResponses[0][1];
	};
	const email = async (id) => (await one("Email/get", { ids: [id], properties: ["mailboxIds", "keywords", "subject"] })).list[0];
	const move = async (id, mailboxIds) => {
		const response = await one("Email/set", { update: { [id]: { mailboxIds } } });
		return response;
	};
	const row = (id) => ({ ...sqlite.prepare("SELECT status, folder_id, private_draft, read, starred FROM messages WHERE id = ?").get(id) });
	const state = async () => (await one("Email/get", { ids: [] })).state;
	return { env, db, sqlite, ctx, one, email, move, row, state };
}

test("a whole set moves a message, refuses two mailboxes and leaves the mail in place", async (t) => {
	const fixture = await setup(t);
	assert.deepEqual(Object.keys((await fixture.email("m-in")).mailboxIds), [INBOX]);
	const refused = await fixture.move("m-in", { [F1]: true, [F2]: true });
	assert.equal(refused.notUpdated["m-in"].type, "tooManyMailboxes");
	assert.equal(fixture.row("m-in").folder_id, null);
	assert.deepEqual((await fixture.move("m-in", { [F1]: true })).updated, { "m-in": null });
	assert.deepEqual(Object.keys((await fixture.email("m-in")).mailboxIds), [F1]);
	assert.deepEqual(fixture.row("m-in"), { status: "received", folder_id: "f1", private_draft: 0, read: 0, starred: 0 });
	assert.deepEqual((await fixture.move("m-in", { [F1]: true })).updated, { "m-in": null }, "same mailbox is a no-op");
});

test("a patch can add and remove in one request, or add first and remove the old mailbox in a second", async (t) => {
	const fixture = await setup(t);
	const oneRequest = await fixture.one("Email/set", { update: { "m-in": { [`mailboxIds/${F1}`]: true, [`mailboxIds/${INBOX}`]: null } } });
	assert.deepEqual(oneRequest.updated, { "m-in": null });
	assert.deepEqual(Object.keys((await fixture.email("m-in")).mailboxIds), [F1]);

	// A client that first adds the new mailbox and later removes the old one ends in the new one.
	const first = await fixture.one("Email/set", { update: { "m-in": { [`mailboxIds/${F2}`]: true } } });
	assert.deepEqual(first.updated["m-in"], { mailboxIds: { [F2]: true } });
	assert.equal(fixture.row("m-in").folder_id, "f2");
	const second = await fixture.one("Email/set", { update: { "m-in": { [`mailboxIds/${F1}`]: null } } });
	assert.deepEqual(second.updated["m-in"], null);
	assert.deepEqual(Object.keys((await fixture.email("m-in")).mailboxIds), [F2]);
	assert.equal(fixture.row("m-in").folder_id, "f2");
});

test("a patch that only removes the current mailbox is refused and never loses the mail", async (t) => {
	const fixture = await setup(t);
	const result = await fixture.one("Email/set", { update: { "m-in": { [`mailboxIds/${INBOX}`]: null } } });
	assert.equal(result.notUpdated["m-in"].type, "invalidProperties");
	assert.deepEqual(result.notUpdated["m-in"].properties, ["mailboxIds"]);
	assert.equal(fixture.row("m-in").status, "received");
	assert.deepEqual(Object.keys((await fixture.email("m-in")).mailboxIds), [INBOX]);
});

test("moves can be undone by the web action undo and by a client patch", async (t) => {
	const fixture = await setup(t);
	const user = { id: "delegate", email: "delegate@example.com", role: "user" };
	const applied = await app.applyMessageActionForUser(fixture.env, user, { action: "folder", messageIds: ["m-in"], folderId: "f1" });
	assert.ok(applied.undoToken);
	assert.deepEqual(Object.keys((await fixture.email("m-in")).mailboxIds), [F1]);
	await app.undoMessageActionForUser(fixture.env, user, applied.undoToken);
	assert.deepEqual(Object.keys((await fixture.email("m-in")).mailboxIds), [INBOX]);
	assert.deepEqual(fixture.row("m-in"), { status: "received", folder_id: null, private_draft: 0, read: 0, starred: 0 });

	await fixture.move("m-in", { [F2]: true });
	const undo = await fixture.one("Email/set", { update: { "m-in": { [`mailboxIds/${INBOX}`]: true, [`mailboxIds/${F2}`]: null } } });
	assert.deepEqual(undo.updated, { "m-in": null });
	assert.deepEqual(Object.keys((await fixture.email("m-in")).mailboxIds), [INBOX]);
});

test("sent mail filed in a folder stays sent; drafts only move to trash; queued mail never becomes sent", async (t) => {
	const fixture = await setup(t);
	await fixture.move("m-sent", { [F1]: true });
	assert.deepEqual(fixture.row("m-sent"), { status: "sent", folder_id: "f1", private_draft: 0, read: 1, starred: 0 });
	assert.deepEqual(Object.keys((await fixture.email("m-sent")).mailboxIds), [F1]);

	for (const target of [F1, INBOX, SENT]) {
		const result = await fixture.move("m-draft", { [target]: true });
		assert.equal(result.notUpdated["m-draft"].type, "invalidProperties", target);
	}
	assert.equal(fixture.row("m-draft").status, "draft");
	assert.deepEqual((await fixture.move("m-draft", { [DRAFTS]: true })).updated, { "m-draft": null });
	const trashed = await fixture.move("m-draft", { [TRASH]: true });
	assert.deepEqual(trashed.updated, { "m-draft": null });
	assert.deepEqual(fixture.row("m-draft"), { status: "trash", folder_id: null, private_draft: 1, read: 1, starred: 0 });

	for (const target of [F1, INBOX, DRAFTS]) {
		const result = await fixture.move("m-queued", { [target]: true });
		assert.equal(result.notUpdated["m-queued"].type, "invalidProperties", target);
	}
	assert.deepEqual((await fixture.move("m-queued", { [SENT]: true })).updated, { "m-queued": null }, "already in Sent is a no-op");
	assert.equal(fixture.row("m-queued").status, "queued");
	assert.deepEqual((await fixture.move("m-queued", { [TRASH]: true })).updated, { "m-queued": null });
	assert.equal(fixture.row("m-queued").status, "trash");

	assert.equal((await fixture.move("m-in", { [SENT]: true })).notUpdated["m-in"].type, "invalidProperties");
	assert.equal((await fixture.move("m-sent", { [INBOX]: true })).notUpdated["m-sent"].type, "invalidProperties");
});

test("Email/import goes into any writable mailbox with keywords and receivedAt, and keeps draft behaviour", async (t) => {
	const fixture = await setup(t);
	const dir = mkdtempSync(join(tmpdir(), "mailflare-jmap-import-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	fixture.env.BUCKET = new app.FileBucket(dir);
	const ctx = fixture.ctx();
	const raw = (messageId, from = "sender@other.test") => new TextEncoder().encode(
		`From: ${from}\r\nTo: team@example.com\r\nSubject: Imported ${messageId}\r\nMessage-ID: <${messageId}@example.com>\r\nDate: Tue, 2 Feb 2021 10:00:00 +0000\r\n\r\nHello ${messageId}`,
	).buffer;
	const upload = async (messageId, from) => (await app.storeUpload(ctx, raw(messageId, from), "message/rfc822", `${messageId}.eml`)).blobId;
	const importOne = async (blobId, mailboxIds, keywords, receivedAt) => {
		const response = await app.processRequest(ctx, {
			using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
			methodCalls: [["Email/import", { emails: { i: { blobId, mailboxIds, keywords, receivedAt } } }, "c"]],
		});
		return response.methodResponses[0][1];
	};

	for (const [name, mailbox, expected] of [
		["inbox", INBOX, { status: "received", direction: "inbound", folder_id: null, private_draft: 0 }],
		["archive", `${TEAM}~archive`, { status: "archived", direction: "inbound", folder_id: null, private_draft: 0 }],
		["spam", `${TEAM}~junk`, { status: "spam", direction: "inbound", folder_id: null, private_draft: 0 }],
		["trash", TRASH, { status: "trash", direction: "inbound", folder_id: null, private_draft: 0 }],
		["sent", SENT, { status: "sent", direction: "outbound", folder_id: null, private_draft: 0 }],
		["folder", F1, { status: "received", direction: "inbound", folder_id: "f1", private_draft: 0 }],
	]) {
		const blobId = await upload(`imp-${name}`);
		const result = await importOne(blobId, { [mailbox]: true }, { orders: true, $flagged: true }, "2026-01-02T03:04:05Z");
		assert.ok(result.created?.i?.id, `${name}: ${JSON.stringify(result)}`);
		const row = { ...fixture.sqlite.prepare("SELECT status, direction, folder_id, private_draft, starred, created_at AS createdAt, subject FROM messages WHERE id = ?").get(result.created.i.id) };
		assert.deepEqual({ status: row.status, direction: row.direction, folder_id: row.folder_id, private_draft: row.private_draft }, expected, name);
		assert.equal(row.starred, 1, name);
		assert.equal(row.createdAt, Math.floor(new Date("2026-01-02T03:04:05Z").getTime() / 1000), name);
		const keywords = Object.keys((await fixture.one("Email/get", { ids: [result.created.i.id], properties: ["keywords", "mailboxIds"] })).list[0].keywords).sort();
		if (name === "spam" || name === "trash") assert.equal(keywords.includes("orders"), false, `${name} hides labels: ${keywords}`);
		else assert.ok(keywords.includes("orders"), `${name}: ${keywords}`);
		assert.ok(keywords.includes("$flagged"), `${name}: ${keywords}`);
		assert.equal(fixture.sqlite.prepare("SELECT count(*) AS n FROM message_labels ml JOIN labels l ON l.id = ml.label_id WHERE ml.message_id = ? AND l.keyword = 'orders'").get(result.created.i.id).n, 1, `${name} keeps the label in the database`);
		assert.equal(fixture.sqlite.prepare("SELECT count(*) AS n FROM labels WHERE mailbox_id = 'mb-team' AND keyword = 'orders'").get().n, 1, name);
	}

	// Drafts keeps the draft behaviour: private, raw bytes under drafts/, From must be an allowed sender.
	const ownCtx = {
		...ctx,
		auth: { ...ctx.auth, userId: "admin", accountId: "admin", user: { id: "admin", email: "admin@example.com", role: "admin" } },
		accountId: "admin",
	};
	const draftBlob = (await app.storeUpload(ownCtx, raw("imp-draft", "admin@example.com"), "message/rfc822", "draft.eml")).blobId;
	const draftResponse = await app.processRequest(ownCtx, {
		using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
		methodCalls: [["Email/import", { emails: { d: { blobId: draftBlob, mailboxIds: { "mb-admin~drafts": true }, keywords: { $seen: true } } } }, "c"]],
	});
	const draft = draftResponse.methodResponses[0][1];
	assert.ok(draft.created?.d?.id, JSON.stringify(draft));
	const draftRow = fixture.sqlite.prepare("SELECT status, private_draft, raw_r2_key, provider_message_id FROM messages WHERE id = ?").get(draft.created.d.id);
	assert.equal(draftRow.status, "draft");
	assert.equal(draftRow.private_draft, 1);
	assert.match(draftRow.raw_r2_key, /^drafts\//);
	assert.equal(draftRow.provider_message_id, "<imp-draft@example.com>");

	const forbiddenBlob = (await app.storeUpload(ownCtx, raw("imp-forbidden", "nobody@else.test"), "message/rfc822", "x.eml")).blobId;
	const forbiddenDraft = await app.processRequest(ownCtx, {
		using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
		methodCalls: [["Email/import", { emails: { d: { blobId: forbiddenBlob, mailboxIds: { "mb-admin~drafts": true }, keywords: {} } } }, "c"]],
	});
	assert.equal(forbiddenDraft.methodResponses[0][1].notCreated.d.type, "forbidden", "a draft's From must be an allowed sender");
	const foreignFolder = await importOne(await upload("imp-foreign"), { "mb-delegate~f~f1": true }, {});
	assert.equal(foreignFolder.notCreated.i.type, "invalidProperties");
	const two = await importOne(await upload("imp-two"), { [INBOX]: true, [F1]: true }, {});
	assert.equal(two.notCreated.i.type, "invalidProperties");

	const reader = await setup(t, { permission: "read_only" });
	reader.env.BUCKET = fixture.env.BUCKET;
	const readerBlob = await app.storeUpload(reader.ctx(), raw("imp-reader"), "message/rfc822", "r.eml");
	const readerImport = await app.processRequest(reader.ctx(), {
		using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
		methodCalls: [["Email/import", { emails: { i: { blobId: readerBlob.blobId, mailboxIds: { [INBOX]: true }, keywords: {} } } }, "c"]],
	});
	assert.equal(readerImport.methodResponses[0][1].notCreated.i.type, "invalidProperties", "a read-only mailbox is not writable");

	const delegate = await setup(t, { permission: "send_on_behalf" });
	delegate.env.BUCKET = fixture.env.BUCKET;
	const delegateBlob = await app.storeUpload(delegate.ctx(), raw("imp-delegate"), "message/rfc822", "d.eml");
	for (const mailbox of [INBOX, SENT, F1]) {
		const refused = await app.processRequest(delegate.ctx(), {
			using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
			methodCalls: [["Email/import", { emails: { i: { blobId: delegateBlob.blobId, mailboxIds: { [mailbox]: true }, keywords: {} } } }, "c"]],
		});
		assert.equal(refused.methodResponses[0][1].notCreated.i.type, "forbidden", `${mailbox}: a delegate cannot import into a system folder or folder`);
	}
});

test("shared mailbox permission levels and mailbox-scoped keys limit JMAP writes", async (t) => {
	const reader = await setup(t, { permission: "read_only" });
	assert.equal((await reader.one("Email/set", { update: { "m-in": { "keywords/$seen": true } } })).notUpdated["m-in"].type, "forbidden");
	assert.equal((await reader.move("m-in", { [F1]: true })).notUpdated["m-in"].type, "forbidden");

	const delegate = await setup(t, { permission: "send_on_behalf", extra: "UPDATE messages SET user_id = 'delegate' WHERE id = 'm-draft'; INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('orders', 'admin', 'mb-team', 'Orders', '#2563eb', 'orders', 0, 1);" });
	assert.deepEqual((await delegate.one("Email/set", { update: { "m-in": { "keywords/$seen": true, "keywords/orders": true } } })).updated, { "m-in": null });
	assert.equal(delegate.row("m-in").read, 1);
	assert.equal((await delegate.move("m-in", { [F1]: true })).notUpdated["m-in"].type, "forbidden");
	assert.equal((await delegate.one("Email/set", { destroy: ["m-in"] })).notDestroyed["m-in"].type, "forbidden");
	assert.deepEqual((await delegate.one("Email/set", { destroy: ["m-draft"] })).destroyed, ["m-draft"], "own draft deletion is allowed");

	const scoped = await setup(t, {
		mailboxIds: ["mb-delegate"],
		extra: "INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, private_draft, created_at) VALUES ('m-own', 'delegate', 'mb-delegate', 'inbound', 'x@example.net', 'delegate@example.com', 'Own', 'received', 0, 0, 7);",
	});
	const scopedGet = await scoped.one("Email/get", { ids: ["m-in", "m-own"] });
	assert.deepEqual(scopedGet.list.map((item) => item.id), ["m-own"]);
	assert.deepEqual(scopedGet.notFound, ["m-in"]);
	assert.equal((await scoped.move("m-in", { [F1]: true })).notUpdated["m-in"].type, "notFound");
	const scopedMoveOut = await scoped.move("m-own", { [F1]: true });
	assert.equal(scopedMoveOut.notUpdated["m-own"].type, "invalidProperties", "a scoped key cannot move into an inaccessible mailbox");
	assert.equal(scoped.row("m-own").folder_id, null);
});
