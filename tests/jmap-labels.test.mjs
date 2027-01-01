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

test("Label/get, Label/query, Label/changes and Label/set need the labels capability in using", async (t) => {
	const { sqlite, one, call, state } = await setup(t);
	const missing = await call([["Label/get", {}, "c"]], ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"]);
	assert.deepEqual(missing.methodResponses[0][0], "error");
	assert.equal(missing.methodResponses[0][1].type, "unknownMethod");
	const missingSet = await call([["Label/set", { create: { l: { name: "L" } } }, "c"]], ["urn:ietf:params:jmap:core"]);
	assert.equal(missingSet.methodResponses[0][1].type, "unknownMethod");
	const missingQuery = await call([["Label/query", {}, "c"]], ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"]);
	assert.equal(missingQuery.methodResponses[0][0], "error");
	assert.equal(missingQuery.methodResponses[0][1].type, "unknownMethod");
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

function insertLabels(sqlite, rows) {
	const insert = sqlite.prepare("INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES (?, ?, ?, ?, '#2563eb', ?, ?, 1)");
	for (const [id, userId, mailboxId, name, keyword, sortOrder] of rows) insert.run(id, userId, mailboxId, name, keyword, sortOrder);
}

test("Label/get without ids keeps its requestTooLarge above 200 labels and points to Label/query", async (t) => {
	const { sqlite, call } = await setup(t);
	insertLabels(sqlite, Array.from({ length: 201 }, (_, index) => {
		const suffix = String(index).padStart(3, "0");
		return [`l-${suffix}`, "admin", "mb-team", `Item ${suffix}`, `item-${index}`, index];
	}));
	const full = await call([["Label/get", {}, "g"]]);
	assert.equal(full.methodResponses[0][0], "error");
	assert.equal(full.methodResponses[0][1].type, "requestTooLarge");
	assert.match(full.methodResponses[0][1].description, /Label\/query/);
	const query = await call([["Label/query", { limit: 1000, calculateTotal: true }, "q"]]);
	assert.equal(query.methodResponses[0][1].ids.length, 200);
	assert.equal(query.methodResponses[0][1].limit, 200);
	assert.equal(query.methodResponses[0][1].total, 201);
});

test("Label/query {} pages through 450 labels with Label/get back references until all are read once", async (t) => {
	const { sqlite, call } = await setup(t);
	const rows = [];
	for (let index = 0; index < 225; index += 1) {
		const suffix = String(index).padStart(3, "0");
		rows.push([`team-${suffix}`, "admin", "mb-team", `Team ${suffix}`, `team-${index}`, index % 7]);
		rows.push([`delegate-${suffix}`, "delegate", "mb-delegate", `Delegate ${suffix}`, `delegate-${index}`, index % 5]);
	}
	insertLabels(sqlite, rows);

	const collected = [];
	let position = 0;
	for (let pages = 1; ; pages += 1) {
		assert.ok(pages <= 10, "paging must finish within a few pages");
		const response = await call([
			["Label/query", position === 0 ? {} : { position }, "q"],
			["Label/get", { "#ids": { resultOf: "q", name: "Label/query", path: "/ids" } }, "g"],
		]);
		assert.equal(response.methodResponses[0][0], "Label/query");
		assert.equal(response.methodResponses[1][0], "Label/get");
		const query = response.methodResponses[0][1];
		const get = response.methodResponses[1][1];
		assert.equal(query.position, position);
		assert.equal(query.limit, 200, "the answer reports the default limit");
		assert.equal(Object.hasOwn(query, "total"), false);
		assert.equal(get.list.length, query.ids.length);
		assert.deepEqual(get.list.map((label) => label.id).sort(), [...query.ids].sort());
		assert.deepEqual(get.notFound, []);
		collected.push(...query.ids);
		if (query.ids.length < query.limit) break;
		position = query.position + query.ids.length;
	}
	assert.equal(collected.length, 450);
	assert.equal(new Set(collected).size, 450);
	assert.deepEqual(collected.filter((id) => id.startsWith("team-")).length, 225);
	assert.deepEqual(collected.filter((id) => id.startsWith("delegate-")).length, 225);
});

test("Label/query default order uses the same comparison as Label/get", async (t) => {
	const { sqlite, one } = await setup(t);
	insertLabels(sqlite, [
		["zebra", "admin", "mb-team", "Zebra", "zebra", 0],
		["aepfel", "admin", "mb-team", "Äpfel", "aepfel", 0],
	]);
	const expected = ["Zebra", "Äpfel"].sort((left, right) => left.localeCompare(right));
	const query = await one("Label/query", {});
	const get = await one("Label/get", {});
	assert.deepEqual(query.ids, get.list.map((label) => label.id));
	assert.deepEqual(query.ids.map((id) => sqlite.prepare("SELECT name FROM labels WHERE id = ?").get(id).name), expected);
});

test("Label/query pages through 450 labels in two mailboxes with Label/get back references", async (t) => {
	const { sqlite, call } = await setup(t);
	const rows = [];
	for (let index = 0; index < 225; index += 1) {
		const suffix = String(index).padStart(3, "0");
		rows.push([`team-${suffix}`, "admin", "mb-team", `Team ${suffix}`, `team-${index}`, index % 7]);
		rows.push([`delegate-${suffix}`, "delegate", "mb-delegate", `Delegate ${suffix}`, `delegate-${index}`, index % 5]);
	}
	insertLabels(sqlite, rows);

	const collected = [];
	let position = 0;
	for (;;) {
		const response = await call([
			["Label/query", { sort: [{ property: "name", isAscending: true }], position, limit: 60, calculateTotal: true }, "q"],
			["Label/get", { "#ids": { resultOf: "q", name: "Label/query", path: "/ids" } }, "g"],
		]);
		assert.equal(response.methodResponses[0][0], "Label/query");
		assert.equal(response.methodResponses[1][0], "Label/get");
		const query = response.methodResponses[0][1];
		const get = response.methodResponses[1][1];
		assert.equal(query.canCalculateChanges, false);
		assert.equal(query.total, 450);
		assert.equal(query.position, position);
		assert.equal(get.list.length, query.ids.length);
		assert.deepEqual(get.list.map((label) => label.id).sort(), [...query.ids].sort());
		assert.deepEqual(get.notFound, []);
		assert.ok(query.ids.length > 0);
		collected.push(...query.ids);
		if (collected.length >= query.total) break;
		position = query.position + query.ids.length;
	}
	assert.equal(collected.length, 450);
	assert.equal(new Set(collected).size, 450);
	assert.deepEqual(collected.filter((id) => id.startsWith("team-")).length, 225);
	assert.deepEqual(collected.filter((id) => id.startsWith("delegate-")).length, 225);
});

test("Label/query handles negative position, anchors and anchorOffset", async (t) => {
	const { sqlite, one } = await setup(t);
	insertLabels(sqlite, [
		["l-a", "admin", "mb-team", "Alpha", "alpha", 0],
		["l-b", "admin", "mb-team", "Bravo", "bravo", 0],
		["l-c", "admin", "mb-team", "Charlie", "charlie", 0],
		["l-d", "admin", "mb-team", "Delta", "delta", 0],
		["l-e", "admin", "mb-team", "Echo", "echo", 0],
	]);
	const byName = [{ property: "name", isAscending: true }];
	assert.deepEqual((await one("Label/query", { sort: byName })).ids, ["l-a", "l-b", "l-c", "l-d", "l-e"]);

	const negative = await one("Label/query", { sort: byName, position: -2, limit: 1, calculateTotal: true });
	assert.equal(negative.position, 3);
	assert.deepEqual(negative.ids, ["l-d"]);
	assert.equal(negative.total, 5);
	const beforeStart = await one("Label/query", { sort: byName, position: -20, limit: 2 });
	assert.equal(beforeStart.position, 0);
	assert.deepEqual(beforeStart.ids, ["l-a", "l-b"]);

	const anchored = await one("Label/query", { sort: byName, anchor: "l-b", anchorOffset: 1, limit: 2 });
	assert.equal(anchored.position, 2);
	assert.deepEqual(anchored.ids, ["l-c", "l-d"]);
	const clamped = await one("Label/query", { sort: byName, anchor: "l-a", anchorOffset: -5, limit: 2 });
	assert.equal(clamped.position, 0);
	assert.deepEqual(clamped.ids, ["l-a", "l-b"]);

	const missing = await one("Label/query", { anchor: "l-missing" });
	assert.equal(missing.type, "anchorNotFound");
	const filteredOut = await one("Label/query", { filter: { mailboxId: "mb-delegate" }, anchor: "l-a" });
	assert.equal(filteredOut.type, "anchorNotFound");
});

test("Label/query honours limit 0, caps at 200 and reports a default or capped limit", async (t) => {
	const { sqlite, one } = await setup(t);
	insertLabels(sqlite, Array.from({ length: 260 }, (_, index) => {
		const suffix = String(index).padStart(3, "0");
		return [`l-${suffix}`, "admin", "mb-team", `Item ${suffix}`, `item-${index}`, index];
	}));
	const zero = await one("Label/query", { limit: 0, calculateTotal: true });
	assert.deepEqual(zero.ids, []);
	assert.equal(zero.position, 0);
	assert.equal(zero.total, 260);
	assert.equal(Object.hasOwn(zero, "limit"), false);
	const capped = await one("Label/query", { limit: 1000, calculateTotal: true });
	assert.equal(capped.ids.length, 200);
	assert.equal(capped.total, 260);
	assert.equal(capped.limit, 200);
	const defaulted = await one("Label/query", { calculateTotal: true });
	assert.equal(defaulted.ids.length, 200);
	assert.equal(defaulted.limit, 200);
	const defaultedNoTotal = await one("Label/query", {});
	assert.equal(defaultedNoTotal.ids.length, 200);
	assert.equal(defaultedNoTotal.limit, 200);
	assert.equal(Object.hasOwn(defaultedNoTotal, "total"), false);
	const rest = await one("Label/query", { position: 200, limit: 1000, calculateTotal: true });
	assert.equal(rest.ids.length, 60);
	assert.equal(rest.ids[0], "l-200");
	assert.equal(rest.limit, 200);
	const aboveMax = await one("Label/query", { limit: 201 });
	assert.equal(aboveMax.ids.length, 200);
	assert.equal(aboveMax.limit, 200);
	const small = await one("Label/query", { limit: 5 });
	assert.equal(small.ids.length, 5);
	assert.equal(Object.hasOwn(small, "limit"), false);
});

test("Label/query filters by mailboxId and name, sorts by name and sortOrder and reports totals on request", async (t) => {
	const { sqlite, one } = await setup(t);
	insertLabels(sqlite, [
		["orders-team", "admin", "mb-team", "Orders", "orders", 2],
		["invoices-team", "admin", "mb-team", "Invoices 2026", "invoices", 0],
		["orders-delegate", "delegate", "mb-delegate", "Orders", "orders", 1],
	]);
	const all = await one("Label/query", {});
	assert.equal(Object.hasOwn(all, "total"), false);
	assert.deepEqual(all.ids, (await one("Label/get", {})).list.map((label) => label.id));

	const team = await one("Label/query", { filter: { mailboxId: "mb-team" }, calculateTotal: true });
	assert.deepEqual(team.ids, ["invoices-team", "orders-team"]);
	assert.equal(team.total, 2);
	const named = await one("Label/query", { filter: { name: "INVOICE" }, calculateTotal: true });
	assert.deepEqual(named.ids, ["invoices-team"]);
	assert.equal(named.total, 1);
	const combined = await one("Label/query", { filter: { mailboxId: "mb-team", name: "orders" }, calculateTotal: true });
	assert.deepEqual(combined.ids, ["orders-team"]);
	assert.equal(combined.total, 1);
	const unknownMailbox = await one("Label/query", { filter: { mailboxId: "mb-missing" }, calculateTotal: true });
	assert.deepEqual(unknownMailbox.ids, []);
	assert.equal(unknownMailbox.total, 0);

	const byNameDesc = await one("Label/query", { filter: { mailboxId: "mb-team" }, sort: [{ property: "name", isAscending: false }] });
	assert.deepEqual(byNameDesc.ids, ["orders-team", "invoices-team"]);
	const bySortOrderDesc = await one("Label/query", { filter: { mailboxId: "mb-team" }, sort: [{ property: "sortOrder", isAscending: false }] });
	assert.deepEqual(bySortOrderDesc.ids, ["orders-team", "invoices-team"]);
	const bySortOrder = await one("Label/query", { filter: { mailboxId: "mb-team" }, sort: [{ property: "sortOrder" }] });
	assert.deepEqual(bySortOrder.ids, ["invoices-team", "orders-team"]);
});

test("Label/query rejects unknown filter and sort properties and unsupported collations", async (t) => {
	const { one } = await setup(t);
	const badFilter = await one("Label/query", { filter: { color: "#2563eb" } });
	assert.equal(badFilter.type, "unsupportedFilter");
	for (const operator of ["AND", "OR", "NOT"]) {
		const badOperator = await one("Label/query", { filter: { operator, conditions: [] } });
		assert.equal(badOperator.type, "unsupportedFilter");
	}
	const badSort = await one("Label/query", { sort: [{ property: "color" }] });
	assert.equal(badSort.type, "unsupportedSort");
	const badKeywordSort = await one("Label/query", { sort: [{ property: "keyword" }] });
	assert.equal(badKeywordSort.type, "unsupportedSort");
	const badCollation = await one("Label/query", { sort: [{ property: "name", collation: "i;bogus" }] });
	assert.equal(badCollation.type, "unsupportedSort");
});

test("Label/query sorts names with every collation the Session advertises", async (t) => {
	const { one } = await setup(t);
	const made = await one("Label/set", { create: { a: { name: "äpfel" }, b: { name: "Ärger" }, c: { name: "Zoo" }, d: { name: "auto" } } });
	const names = new Map(Object.entries({ a: "äpfel", b: "Ärger", c: "Zoo", d: "auto" }).map(([key, name]) => [made.created[key].id, name]));
	const sorted = async (collation) => (await one("Label/query", { sort: [{ property: "name", collation }] })).ids.map((id) => names.get(id));
	assert.deepEqual(await sorted("i;unicode-casemap"), ["auto", "Zoo", "äpfel", "Ärger"]);
	assert.deepEqual(await sorted(undefined), ["auto", "Zoo", "äpfel", "Ärger"]);
	// The ASCII collation folds A-Z only, so Ä sorts before ä.
	assert.deepEqual(await sorted("i;ascii-casemap"), ["auto", "Zoo", "Ärger", "äpfel"]);
});

test("Label/query rejects wrong argument types with invalidArguments", async (t) => {
	const { one } = await setup(t);
	const bad = [
		{ limit: "5" },
		{ limit: [] },
		{ limit: true },
		{ limit: 1.5 },
		{ limit: -1 },
		{ position: "2" },
		{ position: true },
		{ position: 1.5 },
		{ anchorOffset: "1" },
		{ anchorOffset: false },
		{ anchorOffset: 0.5 },
		{ calculateTotal: "yes" },
		{ calculateTotal: 1 },
		{ anchor: 5 },
		{ anchor: [] },
		{ sort: "name" },
		{ sort: [{ property: "name", isAscending: "yes" }] },
	];
	for (const args of bad) {
		const result = await one("Label/query", args);
		assert.equal(result.type, "invalidArguments", JSON.stringify(args));
	}
});

test("Label/query queryState changes when a label is created, renamed or deleted", async (t) => {
	const { one } = await setup(t);
	const query = (args = {}) => one("Label/query", { calculateTotal: true, ...args });
	const before = await query();
	assert.equal(before.canCalculateChanges, false);
	assert.deepEqual(before.ids, []);
	assert.equal(before.total, 0);
	assert.equal((await query()).queryState, before.queryState);

	const created = await one("Label/set", { create: { l: { name: "Orders" } } });
	const id = created.created.l.id;
	const afterCreate = await query();
	assert.notEqual(afterCreate.queryState, before.queryState);
	assert.deepEqual(afterCreate.ids, [id]);
	assert.equal(afterCreate.total, 1);

	await one("Label/set", { update: { [id]: { name: "Invoices" } } });
	const afterRename = await query();
	assert.notEqual(afterRename.queryState, afterCreate.queryState);
	assert.deepEqual((await query({ filter: { name: "invoice" } })).ids, [id]);
	assert.deepEqual((await query({ filter: { name: "orders" } })).ids, []);

	await one("Label/set", { destroy: [id] });
	const afterDelete = await query();
	assert.notEqual(afterDelete.queryState, afterRename.queryState);
	assert.deepEqual(afterDelete.ids, []);
	assert.equal(afterDelete.total, 0);
});

test("Label/query on a mailbox-scoped key lists only labels of its mailboxes", async (t) => {
	const scoped = await setup(t, {
		mailboxIds: ["mb-delegate"],
		extra: "INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('theirs', 'admin', 'mb-team', 'Theirs', '#2563eb', 'theirs', 0, 1), ('mine', 'delegate', 'mb-delegate', 'Mine', '#2563eb', 'mine', 0, 1);",
	});
	const all = await scoped.one("Label/query", { calculateTotal: true });
	assert.deepEqual(all.ids, ["mine"]);
	assert.equal(all.total, 1);
	const other = await scoped.one("Label/query", { filter: { mailboxId: "mb-team" }, calculateTotal: true });
	assert.deepEqual(other.ids, []);
	assert.equal(other.total, 0);
});
