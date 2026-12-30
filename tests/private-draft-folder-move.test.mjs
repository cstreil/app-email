import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "../../../tests/helpers/real-db.mjs";

// A move by JMAP never turns queued or never-sent mail into sent mail, and drafts only move to Trash.
const { app, newDatabase } = await loadApp("private-draft-folder-move", `
	export { emailSet, emailGet } from "./extensions/plugin-app-email/src/jmap/emails.ts";
	export { encodeMailboxRef } from "./extensions/plugin-app-email/src/jmap/ids.ts";
`);
const seed = `${sharedMailboxSeed("read_only")}
	UPDATE mailbox_access SET permission = 'full_access' WHERE user_id = 'author';
	INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('f1','admin','mb-team','F1',1),('f2','admin','mb-team','F2',1);
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, private_draft, created_at) VALUES
		('d-trash','author','mb-team','outbound','team@example.com','x@y.z','secret one','unsent','trash',1,2),
		('d-live','author','mb-team','outbound','team@example.com','x@y.z','secret two','unsent','draft',1,3),
		('s-sent','author','mb-team','outbound','team@example.com','x@y.z','shared','sent','sent',0,4);`;
const ctx = (db, env, id) => ({ env, db, accountId: "acct", origin: "http://localhost", createdIds: {}, memo: undefined,
	auth: { userId: id, user: { id, email: `${id}@example.com`, role: "user" }, scopes: ["jmap"], mailboxIds: null } });
const priv = (sqlite, id) => sqlite.prepare("SELECT private_draft AS p FROM messages WHERE id = ?").get(id).p;

test("a private draft cannot move into a folder and stays hidden from other readers", async (t) => {
	const { env, db, sqlite } = await newDatabase(t, seed);
	const ref = (folderId) => app.encodeMailboxRef({ kind: "folder", mailboxId: "mb-team", folderId });
	const move = (id, folderId) => app.emailSet(ctx(db, env, "author"), { update: { [id]: { mailboxIds: { [ref(folderId)]: true } } } });
	for (const id of ["d-trash", "d-live"]) {
		const result = await move(id, "f1");
		assert.equal(result.notUpdated[id].type, "invalidProperties");
	}
	assert.equal(priv(sqlite, "d-trash"), 1);
	assert.equal(priv(sqlite, "d-live"), 1);
	assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'd-live'").get().status, "draft");
	const seen = await app.emailGet(ctx(db, env, "delegate"), { ids: ["d-trash", "d-live"], properties: ["subject"] });
	assert.deepEqual(seen.list, []);
	assert.deepEqual(seen.notFound.sort(), ["d-live", "d-trash"]);
});

test("filing sent mail in a folder keeps it visible, a draft only moves to trash, and drafts never become sent", async (t) => {
	const { env, db, sqlite } = await newDatabase(t, seed);
	const f1 = app.encodeMailboxRef({ kind: "folder", mailboxId: "mb-team", folderId: "f1" });
	await app.emailSet(ctx(db, env, "author"), { update: { "s-sent": { mailboxIds: { [f1]: true } } } });
	assert.equal(priv(sqlite, "s-sent"), 0);
	assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 's-sent'").get().status, "sent");

	const sentBox = app.encodeMailboxRef({ kind: "role", mailboxId: "mb-team", role: "sent" });
	const refused = await app.emailSet(ctx(db, env, "author"), { update: { "d-live": { mailboxIds: { [sentBox]: true } } } });
	assert.equal(refused.notUpdated["d-live"].type, "invalidProperties");
	assert.equal(priv(sqlite, "d-live"), 1);
	assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'd-live'").get().status, "draft");

	const trash = app.encodeMailboxRef({ kind: "role", mailboxId: "mb-team", role: "trash" });
	const trashed = await app.emailSet(ctx(db, env, "author"), { update: { "d-live": { mailboxIds: { [trash]: true } } } });
	assert.deepEqual(trashed.updated, { "d-live": null });
	assert.equal(priv(sqlite, "d-live"), 1);
	assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'd-live'").get().status, "trash");
});
