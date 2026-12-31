import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "../../../tests/helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("jmap-labels", `
	export { emailChanges, emailGet, emailImport, emailQuery, emailSet, emailGet as getEmail } from "./extensions/plugin-app-email/src/jmap/emails.ts";
	export { mailboxChanges, mailboxGet, mailboxSet } from "./extensions/plugin-app-email/src/jmap/mailboxes.ts";
	export { labelChanges, labelGet, labelSet } from "./extensions/plugin-app-email/src/jmap/labels-methods.ts";
	export { processRequest } from "./extensions/plugin-app-email/src/jmap/processor.ts";
	export { resetStateCache } from "./extensions/plugin-app-email/src/jmap/state-cache.ts";
	export { storeUpload } from "./extensions/plugin-app-email/src/jmap/blobs.ts";
	export { FileBucket } from "./server/runtime/file-bucket.ts";
	export { CAPABILITY_LABELS } from "./extensions/plugin-app-email/src/jmap/constants.ts";
`);
const triggers = readFileSync(new URL("../migrations/sqlite/0003_jmap_message_labels.sql", import.meta.url), "utf8").split("--> statement-breakpoint");

const INBOX = "mb-team~inbox";
const SENT = "mb-team~sent";
const TRASH = "mb-team~trash";
const SPAM = "mb-team~junk";

const mail = `
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, thread_id, created_at) VALUES
		('a1', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'One', 'received', 't1', 2),
		('a2', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Two', 'received', 't1', 3),
		('a3', 'admin', 'mb-team', 'outbound', 'team@example.com', 'x@example.net', 'Three', 'sent', 't1', 4),
		('b1', 'admin', 'mb-team', 'inbound', 'y@example.net', 'team@example.com', 'Other', 'received', NULL, 5);
`;

async function setup(t, { permission = "full_access", extra = "", mailboxIds = null } = {}) {
	const { env, db, sqlite } = await newDatabase(t, sharedMailboxSeed(permission) + mail + extra);
	for (const statement of triggers) if (statement.trim()) sqlite.exec(statement);
	const ctx = (overrides = {}) => ({
		env, db, accountId: "delegate", origin: "http://localhost", createdIds: {}, memo: undefined,
		auth: { userId: "delegate", user: { id: "delegate", email: "delegate@example.com", role: "user" }, scopes: ["jmap"], mailboxIds },
		...overrides,
	});
	const call = async (methodCalls, using = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", app.CAPABILITY_LABELS], overrides = {}) =>
		app.processRequest(ctx(overrides), { using, methodCalls });
	const one = async (name, args, using) => {
		const response = await call([[name, args, "c"]], using);
		return response.methodResponses[0][1];
	};
	const email = async (id, properties) => (await one("Email/get", { ids: [id], ...(properties ? { properties } : {}) })).list[0];
	const keywords = async (id) => Object.keys((await email(id, ["keywords"])).keywords).sort();
	const update = (id, patch) => one("Email/set", { update: { [id]: patch } });
	const query = async (args) => (await one("Email/query", args)).ids.sort();
	const state = async () => (await one("Email/get", { ids: [] })).state;
	const changed = async (since) => one("Email/changes", { sinceState: since });
	return { env, db, sqlite, ctx, call, one, email, keywords, update, query, state, changed };
}

test("labels are keywords on the message's own Email, never Mailboxes or conversation-wide", async (t) => {
	const { sqlite, one, email, keywords } = await setup(t, {
		extra: "INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('orders', 'admin', 'mb-team', 'Orders', '#2563eb', 'orders', 0, 1); INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES ('orders', 'a1', 'mb-team', 1);",
	});
	const a1 = await email("a1", ["keywords", "mailboxIds"]);
	assert.deepEqual(a1.keywords, { orders: true });
	assert.deepEqual(Object.keys(a1.mailboxIds), [INBOX]);
	assert.deepEqual(await keywords("a2"), []);
	const mailboxes = await one("Mailbox/get", {});
	assert.equal(mailboxes.list.some((mailbox) => mailbox.id === "orders" || mailbox.id.endsWith("~f~orders")), false, "labels are not Mailboxes");
	const labels = await one("Label/get", {});
	assert.deepEqual(labels.list, [{ id: "orders", mailboxId: "mb-team", name: "Orders", color: "#2563eb", keyword: "orders", sortOrder: 0 }]);
});

test("a keyword patch labels only that message and creates a missing label from the keyword", async (t) => {
	const { sqlite, update, keywords, one } = await setup(t);
	const result = await update("a1", { "keywords/Rechnungen 2026": true });
	assert.equal(result.notUpdated.a1?.type, "invalidProperties", "space is not allowed in a keyword");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM labels").get().n, 0);

	assert.deepEqual((await update("a1", { "keywords/rechnungen-2026": true })).updated, { a1: null });
	assert.deepEqual(await keywords("a1"), ["rechnungen-2026"]);
	assert.deepEqual(await keywords("a2"), [], "the label is on this message only");
	assert.deepEqual((await one("Label/get", {})).list, [{ id: sqlite.prepare("SELECT id FROM labels").get().id, mailboxId: "mb-team", name: "rechnungen-2026", color: "#2563eb", keyword: "rechnungen-2026", sortOrder: 0 }]);

	await update("a1", { "keywords/rechnungen-2026": false });
	assert.deepEqual(await keywords("a1"), []);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM labels").get().n, 1, "removing the keyword keeps the label");
});

test("a whole keywords set replaces the labels and keeps the system keywords writable", async (t) => {
	const { update, keywords } = await setup(t, {
		extra: "INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('orders', 'admin', 'mb-team', 'Orders', '#2563eb', 'orders', 0, 1), ('urgent', 'admin', 'mb-team', 'Urgent', '#dc2626', 'urgent', 1, 1); INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES ('orders', 'a1', 'mb-team', 1);",
	});
	assert.deepEqual((await update("a1", { keywords: { orders: true, urgent: true, $flagged: true } })).updated, { a1: null });
	assert.deepEqual(await keywords("a1"), ["$flagged", "orders", "urgent"]);
	assert.deepEqual((await update("a1", { keywords: { $seen: true } })).updated, { a1: null });
	assert.deepEqual(await keywords("a1"), ["$seen"]);
});

test("$answered and $forwarded are accepted without an error or a label", async (t) => {
	const { sqlite, update, keywords } = await setup(t);
	const result = await update("a1", { "keywords/$answered": true, "keywords/$forwarded": true });
	assert.deepEqual(result.notUpdated, {});
	assert.deepEqual(await keywords("a1"), []);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM labels").get().n, 0);
	const whole = await update("a1", { keywords: { $answered: true, $forwarded: true } });
	assert.deepEqual(whole.notUpdated, {});
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM labels").get().n, 0);
});

test("invalid keywords and too many keywords are refused by the RFC rules", async (t) => {
	const { sqlite, update } = await setup(t);
	for (const keyword of ["with space", "(bad)", "a]b", "a{b", "a%b", "a*b", 'a"b', "a\\b", "x".repeat(256)]) {
		const result = await update("a1", { [`keywords/${keyword}`]: true });
		assert.equal(result.notUpdated.a1?.type, "invalidProperties", keyword);
	}
	const many = Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`kw-${index}`, true]));
	const refused = await update("a1", { keywords: many });
	assert.equal(refused.notUpdated.a1?.type, "tooManyKeywords");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM labels").get().n, 0);
});

test("hasKeyword, notKeyword, thread keyword filters and keyword sort see labels; trash hides them", async (t) => {
	const { one, update, query, keywords } = await setup(t, {
		extra: "INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('orders', 'admin', 'mb-team', 'Orders', '#2563eb', 'orders', 0, 1);",
	});
	await update("a1", { "keywords/orders": true });
	await update("a3", { "keywords/orders": true });
	assert.deepEqual(await one("Email/query", { filter: { hasKeyword: "orders" } }).then((r) => r.ids.sort()), ["a1", "a3"]);
	assert.deepEqual(await query({ filter: { notKeyword: "orders" } }), ["a2", "b1"]);
	assert.deepEqual(await query({ filter: { someInThreadHaveKeyword: "orders" } }), ["a1", "a2", "a3"]);
	assert.deepEqual(await query({ filter: { allInThreadHaveKeyword: "orders" } }), []);
	await update("a2", { "keywords/orders": true });
	assert.deepEqual(await query({ filter: { allInThreadHaveKeyword: "orders" } }), ["a1", "a2", "a3"]);
	await update("a2", { "keywords/orders": false });
	assert.deepEqual(await query({ filter: { noneInThreadHaveKeyword: "orders" } }), ["b1"]);
	const sorted = await one("Email/query", { sort: [{ property: "hasKeyword", keyword: "orders", isAscending: false }, { property: "receivedAt", isAscending: true }] });
	assert.equal(sorted.ids[0], "a1");
	assert.deepEqual(sorted.ids.slice(0, 2).sort(), ["a1", "a3"]);

	await update("a1", { mailboxIds: { [TRASH]: true } });
	assert.deepEqual(await keywords("a1"), []);
	assert.deepEqual(await query({ filter: { hasKeyword: "orders" } }), ["a3"]);
	assert.deepEqual(await query({ filter: { notKeyword: "orders" } }).then((ids) => ids.includes("a1")), true);
	assert.equal(Object.keys((await one("Email/get", { ids: ["a1"], properties: ["keywords"] })).list[0].keywords).includes("orders"), false);
	await update("a1", { mailboxIds: { [INBOX]: true } });
	assert.deepEqual(await keywords("a1"), ["orders"], "the label is back when the mail returns");
});

test("Label/get, Label/changes and Label/set need the labels capability in using", async (t) => {
	const { sqlite, one, call, state } = await setup(t);
	const missing = await call([["Label/get", {}, "c"]], ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"]);
	assert.deepEqual(missing.methodResponses[0][0], "error");
	assert.equal(missing.methodResponses[0][1].type, "unknownMethod");
	const missingSet = await call([["Label/set", { create: { l: { name: "L" } } }, "c"]], ["urn:ietf:params:jmap:core"]);
	assert.equal(missingSet.methodResponses[0][1].type, "unknownMethod");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM labels").get().n, 0);

	let since = await state();
	const created = await one("Label/set", { create: { l: { name: "Rechnungen 2026", color: "#dc2626", sortOrder: 7 } } });
	const id = created.created.l.id;
	assert.equal(created.created.l.keyword, "rechnungen-2026");
	assert.equal(created.created.l.sortOrder, 7);
	const labelCreated = await one("Label/changes", { sinceState: since });
	assert.deepEqual(labelCreated.created.includes(id), true);
	const emailStateAfterLabel = await one("Email/changes", { sinceState: since });
	assert.equal(Array.isArray(emailStateAfterLabel.updated), true, "a label change still moves the Email state and stays calculable");
	assert.notEqual(emailStateAfterLabel.newState, since);

	since = await state();
	await one("Label/set", { update: { [id]: { name: "Invoices", color: "#2563eb", sortOrder: 1 } } });
	const renamed = await one("Label/get", { ids: [id] });
	assert.equal(renamed.list[0].name, "Invoices");
	assert.equal(renamed.list[0].keyword, "rechnungen-2026", "the keyword survives a rename");
	const labelUpdated = await one("Label/changes", { sinceState: since });
	assert.deepEqual(labelUpdated.updated.includes(id), true);

	const duplicate = await one("Label/set", { create: { l2: { name: "Invoices" } } });
	assert.equal(duplicate.notCreated.l2.type, "invalidProperties");
	const destroyed = await one("Label/set", { destroy: [id] });
	assert.deepEqual(destroyed.destroyed, [id]);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM labels").get().n, 0);
});

test("label changes and label membership reach Email/changes, Label/changes and the change log", async (t) => {
	const { sqlite, one, update, state } = await setup(t);
	let since = await state();
	await update("a1", { "keywords/orders": true });
	const labelId = sqlite.prepare("SELECT id FROM labels WHERE keyword = 'orders'").get().id;
	const emails = await one("Email/changes", { sinceState: since });
	assert.deepEqual(emails.updated, ["a1"]);
	const labels = await one("Label/changes", { sinceState: since });
	assert.deepEqual(labels.created, [labelId]);
	assert.deepEqual(labels.updated, [], "created and then updated coalesces to created");

	since = await state();
	await update("a1", { "keywords/orders": false });
	const emailsAfter = await one("Email/changes", { sinceState: since });
	assert.deepEqual(emailsAfter.updated, ["a1"]);
	const labelsAfter = await one("Label/changes", { sinceState: since });
	assert.ok(labelsAfter.updated.includes(labelId));

	await update("a1", { "keywords/orders": true });
	since = await state();
	await one("Label/set", { update: { [labelId]: { name: "Renamed only" } } });
	const renamedEmails = await one("Email/changes", { sinceState: since });
	assert.deepEqual(renamedEmails.updated, [], "a label rename writes no email change rows");
	since = await state();
	await one("Label/set", { update: { [labelId]: { keyword: "invoices" } } });
	const keywordEmails = await one("Email/changes", { sinceState: since });
	assert.deepEqual(keywordEmails.updated, ["a1"]);
	const keywordLabels = await one("Label/changes", { sinceState: since });
	assert.ok(keywordLabels.updated.includes(labelId));
});

test("destroying a label removes it from mail without deleting mail and reaches changes", async (t) => {
	const { sqlite, one, state, keywords } = await setup(t, {
		extra: "INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('orders', 'admin', 'mb-team', 'Orders', '#2563eb', 'orders', 0, 1); INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES ('orders', 'a1', 'mb-team', 1);",
	});
	const since = await state();
	const destroyed = await one("Label/set", { destroy: ["orders"] });
	assert.deepEqual(destroyed.destroyed, ["orders"]);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE id = 'a1'").get().n, 1);
	assert.deepEqual(await keywords("a1"), []);
	const emails = await one("Email/changes", { sinceState: since });
	assert.deepEqual(emails.updated, ["a1"]);
	const labels = await one("Label/changes", { sinceState: since });
	assert.deepEqual(labels.destroyed, ["orders"]);
});

test("Email/set create applies keyword labels", async (t) => {
	const { sqlite, one, keywords } = await setup(t);
	const draft = await one("Email/set", {
		create: {
			d: {
				mailboxIds: { "mb-team~drafts": true },
				from: [{ email: "team@example.com" }],
				to: [{ email: "x@example.net" }],
				subject: "Draft",
				keywords: { orders: true, $flagged: true },
				bodyValues: { t: { value: "body" } },
				textBody: [{ partId: "t" }],
			},
		},
	});
	assert.ok(draft.created?.d, JSON.stringify(draft));
	assert.deepEqual(await keywords(draft.created.d.id), ["$draft", "$flagged", "$seen", "orders"]);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM labels WHERE mailbox_id = 'mb-team' AND keyword = 'orders'").get().n, 1);
});

test("a read-only sharee cannot change labels; a delegate may label only their message", async (t) => {
	const reader = await setup(t, { permission: "read_only" });
	assert.equal((await reader.update("a1", { "keywords/orders": true })).notUpdated.a1.type, "forbidden");
	assert.equal(reader.sqlite.prepare("SELECT count(*) AS n FROM labels").get().n, 0);

	const delegate = await setup(t, { permission: "send_on_behalf" });
	const refused = await delegate.update("a1", { "keywords/orders": true });
	assert.equal(refused.notUpdated.a1.type, "forbidden", "creating a label through a keyword needs full access");
	assert.equal(delegate.sqlite.prepare("SELECT count(*) AS n FROM labels").get().n, 0);
	delegate.sqlite.exec("INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('orders', 'admin', 'mb-team', 'Orders', '#2563eb', 'orders', 0, 1)");
	assert.deepEqual((await delegate.update("a1", { "keywords/orders": true })).updated, { a1: null });
	assert.equal((await delegate.one("Label/set", { update: { orders: { name: "Renamed" } } })).notUpdated.orders.type, "forbidden");
});

test("a keyword longer than the label name limit keeps its full keyword and a shortened name", async (t) => {
	const { sqlite, update, one } = await setup(t);
	const keyword = "k".repeat(100);
	assert.deepEqual((await update("a1", { [`keywords/${keyword}`]: true })).updated, { a1: null });
	const label = sqlite.prepare("SELECT name, keyword FROM labels").get();
	assert.equal(label.keyword, keyword);
	assert.equal(label.name, keyword.slice(0, 80));
	assert.equal(label.name.length, 80);
	const listed = (await one("Label/get", {})).list[0];
	assert.equal(listed.keyword, keyword);
	assert.equal(listed.name, keyword.slice(0, 80));
});

test("creating labels through keywords is capped at 500 per mailbox", async (t) => {
	const { sqlite, update } = await setup(t);
	const insert = sqlite.prepare("INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES (?, 'admin', 'mb-team', ?, '#2563eb', ?, 0, 1)");
	for (let index = 0; index < 500; index += 1) insert.run(`l${index}`, `Label ${index}`, `label-${index}`);
	const result = await update("a1", { "keywords/one-more": true });
	assert.equal(result.notUpdated.a1.type, "overQuota");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM labels").get().n, 500);
});

test("a mailbox-scoped key sees only labels of its own mailboxes", async (t) => {
	const scoped = await setup(t, {
		mailboxIds: ["mb-delegate"],
		extra: "INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('theirs', 'admin', 'mb-team', 'Theirs', '#2563eb', 'theirs', 0, 1);",
	});
	assert.deepEqual((await scoped.one("Label/get", {})).list, []);
	const update = await scoped.one("Label/set", { destroy: ["theirs"] });
	assert.deepEqual(update.notDestroyed.theirs, { type: "notFound" });
	assert.equal(scoped.sqlite.prepare("SELECT count(*) AS n FROM labels WHERE id = 'theirs'").get().n, 1);
});
