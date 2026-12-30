import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "../../../tests/helpers/real-db.mjs";

// A conversation's labels are extra JMAP mailboxes of each of its messages.
const { app, newDatabase } = await loadApp("jmap-labels", `
	export { emailChanges, emailGet, emailQuery, emailSet } from "./extensions/plugin-app-email/src/jmap/emails.ts";
	export { mailboxGet, mailboxSet } from "./extensions/plugin-app-email/src/jmap/mailboxes.ts";
	export { resetStateCache } from "./extensions/plugin-app-email/src/jmap/state-cache.ts";
`);
const migration = readFileSync(new URL("../migrations/sqlite/0003_jmap_message_labels.sql", import.meta.url), "utf8").split("--> statement-breakpoint");

const INBOX = "mb-team~inbox";
const ARCHIVE = "mb-team~archive";
const TRASH = "mb-team~trash";
const SENT = "mb-team~sent";
const ORDERS = "mb-team~f~orders";
const URGENT = "mb-team~f~urgent";

/** Conversation t1 (a1, a2 received, a3 sent) and a lone message b1. */
const mail = `
	INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('orders', 'admin', 'mb-team', 'Orders', '#2563eb', 'orders', 0, 1), ('urgent', 'admin', 'mb-team', 'Urgent', '#dc2626', 'urgent', 1, 1);
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, thread_id, created_at) VALUES
		('a1', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'One', 'received', 't1', 2),
		('a2', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Two', 'received', 't1', 3),
		('a3', 'admin', 'mb-team', 'outbound', 'team@example.com', 'x@example.net', 'Three', 'sent', 't1', 4),
		('b1', 'admin', 'mb-team', 'inbound', 'y@example.net', 'team@example.com', 'Other', 'received', NULL, 5);
`;
const label = (folder, threadKey) => `INSERT OR IGNORE INTO message_labels (label_id, message_id, mailbox_id, created_at) SELECT '${folder}', id, 'mb-team', 1 FROM messages WHERE mailbox_id = 'mb-team' AND (thread_id = '${threadKey}' OR id = '${threadKey}');`;

async function setup(t, { extra = "", permission = "full_access", before = "" } = {}) {
	const { env, db, sqlite } = await newDatabase(t, sharedMailboxSeed(permission) + mail + before);
	for (const statement of migration) sqlite.exec(statement);
	sqlite.exec(extra);
	const ctx = () => ({
		env, db, accountId: "acct", origin: "http://localhost", createdIds: {}, memo: undefined,
		auth: { userId: "delegate", user: { id: "delegate", email: "delegate@example.com", role: "user" }, scopes: ["jmap"], mailboxIds: null },
	});
	const boxes = async (id) => Object.keys((await app.emailGet(ctx(), { ids: [id], properties: ["mailboxIds"] })).list[0].mailboxIds).sort();
	const update = (id, patch) => app.emailSet({ ...ctx(), memo: null }, { update: { [id]: patch } });
	const query = async (filter) => (await app.emailQuery(ctx(), { filter })).ids.sort();
	const state = async () => (await app.emailGet(ctx(), { ids: [] })).state;
	const changed = async (since) => (await app.emailChanges(ctx(), { sinceState: since })).updated.sort();
	const totals = async () => Object.fromEntries((await app.mailboxGet(ctx(), {})).list.map((box) => [box.id, [box.totalEmails, box.unreadEmails]]));
	return { sqlite, ctx, boxes, update, query, state, changed, totals };
}

test("a label shows on every message of its conversation, next to the system mailbox", async (t) => {
	const { boxes, query, totals } = await setup(t, { extra: label("orders", "t1") + label("orders", "b1") + label("urgent", "t1") });
	assert.deepEqual(await boxes("a1"), [ORDERS, URGENT, INBOX].sort());
	assert.deepEqual(await boxes("a3"), [ORDERS, URGENT, SENT].sort());
	assert.deepEqual(await boxes("b1"), [ORDERS, INBOX].sort());
	assert.deepEqual(await query({ inMailbox: ORDERS }), ["a1", "a2", "a3", "b1"]);
	assert.deepEqual(await query({ inMailbox: INBOX }), ["a1", "a2", "b1"]);
	const counts = await totals();
	assert.deepEqual(counts[ORDERS], [4, 3]);
	assert.deepEqual(counts[URGENT], [3, 2]);
	assert.deepEqual(counts[INBOX], [3, 3]);
	assert.deepEqual(counts["mb-team"], [4, 3], "a labelled message counts once for the address");
});

test("adding and removing a label changes the whole conversation and moves nothing", async (t) => {
	const { sqlite, boxes, update, state, changed } = await setup(t);
	let since = await state();
	assert.deepEqual((await update("a1", { [`mailboxIds/${ORDERS}`]: true })).updated, { a1: null });
	assert.deepEqual(await boxes("a2"), [ORDERS, INBOX].sort());
	assert.deepEqual(await changed(since), ["a1", "a2", "a3"]);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE folder_id IS NOT NULL").get().n, 0);

	since = await state();
	assert.deepEqual((await update("a1", { mailboxIds: { [INBOX]: true, [ORDERS]: true } })).updated, { a1: null });
	assert.deepEqual(await changed(since), [], "setting the ids it already has is no change");

	assert.deepEqual((await update("a2", { [`mailboxIds/${ORDERS}`]: null })).updated, { a2: null });
	assert.deepEqual(await boxes("a1"), [INBOX]);
	assert.deepEqual(await changed(since), ["a1", "a2", "a3"]);
});

test("a move to a label archives the mail, whether a client sends the whole set or a patch", async (t) => {
	const { boxes, update, query } = await setup(t);
	const whole = await update("b1", { mailboxIds: { [ORDERS]: true } });
	assert.deepEqual(whole.updated.b1, { mailboxIds: { [ARCHIVE]: true, [ORDERS]: true } });
	const patch = await update("a1", { [`mailboxIds/${ORDERS}`]: true, [`mailboxIds/${INBOX}`]: null });
	assert.deepEqual(patch.updated.a1, { mailboxIds: { [ARCHIVE]: true, [ORDERS]: true } });
	assert.deepEqual(await boxes("a1"), [ORDERS, ARCHIVE].sort());
	assert.deepEqual(await boxes("a2"), [ORDERS, INBOX].sort(), "the label is the conversation's, the move is the message's");
	assert.deepEqual(await query({ inMailbox: INBOX }), ["a2"]);
	assert.deepEqual(await query({ inMailbox: ORDERS }), ["a1", "a2", "a3", "b1"]);
});

test("a labelled mail that leaves the inbox is archived, and sent mail stays in Sent", async (t) => {
	const { boxes, update } = await setup(t, { extra: label("orders", "t1") });
	assert.deepEqual((await update("a1", { [`mailboxIds/${INBOX}`]: null })).updated.a1, { mailboxIds: { [ARCHIVE]: true, [ORDERS]: true } });
	await update("a3", { mailboxIds: { [URGENT]: true } });
	assert.deepEqual(await boxes("a3"), [URGENT, SENT].sort());
	assert.deepEqual(await boxes("a1"), [URGENT, ARCHIVE].sort());
});

test("a move to a label can be undone by a client that does not know of the archive yet", async (t) => {
	const { boxes, update } = await setup(t);
	await update("b1", { [`mailboxIds/${ORDERS}`]: true, [`mailboxIds/${INBOX}`]: null });
	const undone = await update("b1", { [`mailboxIds/${INBOX}`]: true, [`mailboxIds/${ORDERS}`]: null });
	assert.deepEqual(undone.updated.b1, { mailboxIds: { [INBOX]: true } });
	assert.deepEqual(await boxes("b1"), [INBOX]);
});

test("archiving with a one-mailbox client keeps the conversation's labels; a patch may take them off", async (t) => {
	const { boxes, update } = await setup(t, { extra: label("orders", "t1") });
	const result = await update("a1", { mailboxIds: { [ARCHIVE]: true } });
	assert.deepEqual(result.updated.a1, { mailboxIds: { [ARCHIVE]: true, [ORDERS]: true } });
	assert.deepEqual(await boxes("a2"), [ORDERS, INBOX].sort());
	await update("a2", { [`mailboxIds/${INBOX}`]: null, [`mailboxIds/${ORDERS}`]: null, [`mailboxIds/${ARCHIVE}`]: true });
	assert.deepEqual(await boxes("a2"), [ARCHIVE]);
	assert.deepEqual(await boxes("a1"), [ARCHIVE]);
});

test("trashed mail shows no labels, keeps them for the conversation, and returns when it is labelled", async (t) => {
	const { sqlite, boxes, update, query, totals } = await setup(t, { extra: label("orders", "t1") });
	await update("a1", { [`mailboxIds/${INBOX}`]: null, [`mailboxIds/${ORDERS}`]: null, [`mailboxIds/${TRASH}`]: true });
	assert.deepEqual(await boxes("a1"), [TRASH]);
	assert.deepEqual(await boxes("a2"), [ORDERS, INBOX].sort());
	assert.deepEqual(await query({ inMailbox: ORDERS }), ["a2", "a3"]);
	assert.deepEqual(await query({ inMailboxOtherThan: [TRASH] }), ["a2", "a3", "b1"]);
	assert.deepEqual((await totals())[ORDERS], [2, 1]);
	const back = await update("a1", { mailboxIds: { [URGENT]: true } });
	assert.deepEqual(back.updated.a1, { mailboxIds: { [ARCHIVE]: true, [ORDERS]: true, [URGENT]: true } });
	assert.deepEqual(await boxes("a1"), [ORDERS, URGENT, ARCHIVE].sort());
	assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'a1'").get().status, "archived");
});

test("inMailboxOtherThan matches mail that is also in a mailbox outside the list", async (t) => {
	const { query } = await setup(t, { extra: label("orders", "t1") });
	assert.deepEqual(await query({ inMailboxOtherThan: [ORDERS] }), ["a1", "a2", "a3", "b1"]);
	assert.deepEqual(await query({ inMailboxOtherThan: [INBOX] }), ["a1", "a2", "a3"]);
	assert.deepEqual(await query({ inMailboxOtherThan: [INBOX, ORDERS] }), ["a3"]);
	assert.deepEqual(await query({ inMailboxOtherThan: ["mb-team"] }), []);
	assert.deepEqual(await query({ operator: "NOT", conditions: [{ inMailbox: ORDERS }] }), ["b1"]);
});

test("one request may update several messages of a conversation without undoing itself", async (t) => {
	const { ctx, boxes } = await setup(t);
	const result = await app.emailSet({ ...ctx(), memo: null }, { update: { a1: { mailboxIds: { [INBOX]: true, [ORDERS]: true } }, a2: { mailboxIds: { [INBOX]: true } } } });
	assert.deepEqual(result.updated, { a1: null, a2: null });
	assert.deepEqual(await boxes("a1"), [ORDERS, INBOX].sort());
});

test("invalid sets are refused and change nothing", async (t) => {
	const { sqlite, update } = await setup(t, { extra: "INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('theirs', 'admin', 'mb-admin', 'Theirs', '#2563eb', 'theirs', 0, 1);" });
	for (const mailboxIds of [{}, { [INBOX]: true, [ARCHIVE]: true }, { "mb-team": true }, { [ARCHIVE]: true, "mb-team~f~nope": true }, { [ARCHIVE]: true, "mb-team~f~theirs": true }, { [INBOX]: true, "mb-admin~f~theirs": true }, { [SENT]: true }]) {
		assert.equal((await update("b1", { mailboxIds })).notUpdated.b1?.type, "invalidProperties", JSON.stringify(mailboxIds));
	}
	assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'b1'").get().status, "received");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM message_labels").get().n, 0);
});

test("a delegate may label but not move, and a read-only reader may do neither", async (t) => {
	const delegate = await setup(t, { permission: "send_on_behalf" });
	assert.deepEqual((await delegate.update("b1", { [`mailboxIds/${ORDERS}`]: true })).updated, { b1: null });
	assert.equal((await delegate.update("b1", { mailboxIds: { [ARCHIVE]: true, [ORDERS]: true } })).notUpdated.b1.type, "forbidden");
	assert.equal((await delegate.update("b1", { mailboxIds: { [ORDERS]: true } })).notUpdated.b1.type, "forbidden", "a move to a label archives");
	const reader = await setup(t, { permission: "read_only" });
	assert.equal((await reader.update("b1", { [`mailboxIds/${ORDERS}`]: true })).notUpdated.b1.type, "forbidden");
	assert.equal(reader.sqlite.prepare("SELECT count(*) AS n FROM message_labels").get().n, 0);
});

test("a label in use is only deleted when the client asks for it, and its mail stays", async (t) => {
	const { sqlite, ctx, boxes, state, changed } = await setup(t, { extra: label("orders", "t1") });
	const refused = await app.mailboxSet({ ...ctx(), memo: null }, { destroy: [ORDERS, URGENT] });
	assert.deepEqual(refused.notDestroyed, { [ORDERS]: { type: "mailboxHasEmail" } });
	assert.deepEqual(refused.destroyed, [URGENT]);
	const since = await state();
	const removed = await app.mailboxSet({ ...ctx(), memo: null }, { destroy: [ORDERS], onDestroyRemoveEmails: true });
	assert.deepEqual(removed.destroyed, [ORDERS]);
	assert.deepEqual(await boxes("a1"), [INBOX]);
	assert.deepEqual(await changed(since), ["a1", "a2", "a3"]);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE status = 'trash'").get().n, 0);
});

test("mail still filed in an old folder is readable and moves back to the inbox", async (t) => {
	const { sqlite, boxes, update, query, totals } = await setup(t, { extra: "INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES ('orders', 'admin', 'mb-team', 'Orders', '#2563eb', 1); UPDATE messages SET folder_id = 'orders' WHERE id = 'b1';" + label("orders", "b1") });
	assert.deepEqual(await boxes("b1"), [ORDERS]);
	assert.deepEqual(await query({ inMailbox: ORDERS }), ["b1"]);
	assert.deepEqual((await totals())[ORDERS], [1, 1], "counted once");
	assert.deepEqual((await update("b1", { mailboxIds: { [INBOX]: true, [ORDERS]: true } })).updated, { b1: null });
	assert.deepEqual(await boxes("b1"), [ORDERS, INBOX].sort());
	assert.equal(sqlite.prepare("SELECT folder_id FROM messages WHERE id = 'b1'").get().folder_id, null);
});

test("a queued message can be labelled without being marked as sent", async (t) => {
	const { sqlite, update } = await setup(t, { extra: "UPDATE messages SET status = 'queued' WHERE id = 'a3';" });
	assert.deepEqual((await update("a3", { [`mailboxIds/${ORDERS}`]: true })).updated, { a3: null });
	assert.equal(sqlite.prepare("SELECT status FROM messages WHERE id = 'a3'").get().status, "queued");
});

test("cached counts and queries follow a label set outside JMAP", async (t) => {
	const { sqlite, ctx, query, totals } = await setup(t);
	assert.deepEqual(await query({ inMailbox: ORDERS }), []);
	assert.deepEqual((await totals())[ORDERS], [0, 0]);
	sqlite.exec(label("orders", "t1"));
	assert.deepEqual(await query({ inMailbox: ORDERS }), ["a1", "a2", "a3"]);
	assert.deepEqual((await totals())[ORDERS], [3, 2]);
	app.resetStateCache(ctx());
	assert.deepEqual((await totals())[ORDERS], [3, 2]);
});

test("the migration reports mail that was labelled before it", async (t) => {
	const { sqlite } = await setup(t, { before: label("orders", "t1") + label("urgent", "t1") + label("orders", "b1") + "DELETE FROM jmap_changes;" });
	assert.deepEqual(sqlite.prepare("SELECT object_id AS id, change FROM jmap_changes ORDER BY object_id").all().map((row) => `${row.id} ${row.change}`), ["a1 updated", "a2 updated", "a3 updated", "b1 updated"]);
});
