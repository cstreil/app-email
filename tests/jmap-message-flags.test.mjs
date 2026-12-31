import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "../../../tests/helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("jmap-message-flags", `
	export { processRequest, validateRequest, SUPPORTED_CAPABILITIES } from "./extensions/plugin-app-email/src/jmap/processor.ts";
	export { storeUpload } from "./extensions/plugin-app-email/src/jmap/blobs.ts";
	export { resetStateCache } from "./extensions/plugin-app-email/src/jmap/state-cache.ts";
	export { buildSession } from "./extensions/plugin-app-email/src/jmap/session.ts";
	export { FileBucket } from "./server/runtime/file-bucket.ts";
	export { CAPABILITY_SERVER, CAPABILITY_LABELS, CAPABILITY_LABELS_DEPRECATED } from "./extensions/plugin-app-email/src/jmap/constants.ts";
`);
const migration = readFileSync(new URL("../migrations/sqlite/0004_message_flags.sql", import.meta.url), "utf8")
	.split("--> statement-breakpoint")
	.map((statement) => statement.trim())
	.filter(Boolean);
const packageVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const INBOX = "mb-team~inbox";
const DRAFTS = "mb-team~drafts";
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];

const mail = `
	INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, status, read, starred, thread_id, created_at) VALUES
		('a1', 'admin', 'mb-team', 'inbound', '<a1@example.net>', 'x@example.net', 'team@example.com', 'One', 'received', 0, 0, 't1', 2),
		('a2', 'admin', 'mb-team', 'inbound', '<a2@example.net>', 'x@example.net', 'team@example.com', 'Two', 'received', 0, 0, 't1', 3),
		('b1', 'admin', 'mb-team', 'inbound', '<b1@example.net>', 'y@example.net', 'team@example.com', 'Other', 'received', 0, 0, NULL, 5);
`;

async function setup(t, { migrated = true, permission = "full_access", extra = "" } = {}) {
	const { env, db, sqlite } = await newDatabase(t, sharedMailboxSeed(permission) + mail + extra);
	if (migrated) for (const statement of migration) sqlite.exec(statement);
	const bucketDir = mkdtempSync(join(tmpdir(), "mailflare-flags-"));
	env.BUCKET = new app.FileBucket(bucketDir);
	t.after(() => rmSync(bucketDir, { recursive: true, force: true }));
	const ctx = (overrides = {}) => ({
		env, db, accountId: "delegate", origin: "http://localhost", createdIds: {}, memo: undefined,
		auth: { userId: "delegate", user: { id: "delegate", email: "delegate@example.com", role: "user" }, scopes: ["jmap"], mailboxIds: null },
		...overrides,
	});
	const call = (methodCalls, using = USING, overrides = {}) => app.processRequest(ctx(overrides), { using, methodCalls });
	const one = async (name, args, using = USING) => {
		const response = await call([[name, args, "c"]], using);
		const [method, result] = response.methodResponses[0];
		if (method === "error") throw new Error(`${name}: ${JSON.stringify(result)}`);
		return result;
	};
	const keywords = async (id) => Object.keys((await one("Email/get", { ids: [id], properties: ["keywords"] })).list[0].keywords).sort();
	const update = (id, patch) => one("Email/set", { update: { [id]: patch } });
	const query = async (args) => (await one("Email/query", args)).ids.sort();
	const state = async () => (await one("Email/get", { ids: [] })).state;
	const flags = (id) => sqlite.prepare("SELECT answered, forwarded FROM message_flags WHERE message_id = ?").get(id);
	return { env, db, sqlite, ctx, call, one, keywords, update, query, state, flags };
}

test("system flags are stored by Email/set create, whole map and patches, and returned by Email/get", async (t) => {
	const { sqlite, one, keywords, update, flags } = await setup(t);
	assert.equal(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'message_draft_origins' AND name = 'message_draft_origins_source_idx'").get()?.name, "message_draft_origins_source_idx");
	assert.deepEqual(await keywords("a1"), []);
	assert.equal((await update("a1", { "keywords/$answered": true })).updated.a1, null);
	assert.deepEqual(await keywords("a1"), ["$answered"]);
	assert.deepEqual({ ...flags("a1") }, { answered: 1, forwarded: 0 });

	await update("a1", { "keywords/$forwarded": true, "keywords/$answered": false });
	assert.deepEqual(await keywords("a1"), ["$forwarded"]);
	assert.deepEqual({ ...flags("a1") }, { answered: 0, forwarded: 1 });

	await update("a1", { keywords: { $seen: true, $answered: true } });
	assert.deepEqual(await keywords("a1"), ["$answered", "$seen"]);
	assert.deepEqual({ ...flags("a1") }, { answered: 1, forwarded: 0 });

	await update("a1", { keywords: { $seen: true } });
	assert.deepEqual(await keywords("a1"), ["$seen"]);
	assert.equal(flags("a1"), undefined);

	await update("a1", { "keywords/$forwarded": false });
	assert.equal(flags("a1"), undefined);

	const created = await one("Email/set", { create: { d: {
		mailboxIds: { [DRAFTS]: true },
		from: [{ email: "team@example.com" }],
		to: [{ email: "friend@example.net" }],
		subject: "Re: One",
		keywords: { $answered: true, $forwarded: true },
		bodyValues: { t: { value: "body" } },
		textBody: [{ partId: "t" }],
	} } });
	const id = created.created.d.id;
	assert.deepEqual(Object.keys(created.created.d.keywords).sort(), ["$answered", "$draft", "$forwarded", "$seen"]);
	assert.deepEqual({ ...flags(id) }, { answered: 1, forwarded: 1 });
	assert.deepEqual(await keywords(id), ["$answered", "$draft", "$forwarded", "$seen"]);
	assert.ok(sqlite.prepare("SELECT 1 FROM message_flags WHERE message_id = ?").get(id));
});

test("Email/import stores answered and forwarded keywords", async (t) => {
	const { env, sqlite, ctx, one, keywords, flags } = await setup(t);
	const raw = new TextEncoder().encode([
		"From: sender@example.net",
		"To: team@example.com",
		"Subject: Imported",
		"Message-ID: <imported-flags@example.net>",
		"Date: Tue, 2 Feb 2021 10:00:00 +0000",
		"",
		"Hello",
	].join("\r\n")).buffer;
	const upload = await app.storeUpload(ctx(), raw, "message/rfc822", "imported.eml");
	const imported = await one("Email/import", { emails: { i: {
		blobId: upload.blobId,
		mailboxIds: { [INBOX]: true },
		keywords: { $answered: true, $forwarded: true },
	} } });
	const id = imported.created.i.id;
	assert.deepEqual({ ...flags(id) }, { answered: 1, forwarded: 1 });
	assert.deepEqual(await keywords(id), ["$answered", "$forwarded"]);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE subject = 'Imported'").get().n, 1);
	assert.ok(env.BUCKET);
});

test("flag keywords have the same rights as $seen and $flagged", async (t) => {
	const readOnly = await setup(t, { permission: "read_only" });
	const seenDenied = await readOnly.update("a1", { "keywords/$seen": true });
	assert.equal(seenDenied.notUpdated.a1?.type, "forbidden");
	const answeredDenied = await readOnly.update("a1", { "keywords/$answered": true });
	assert.equal(answeredDenied.notUpdated.a1?.type, "forbidden");
	assert.equal(readOnly.flags("a1"), undefined);

	const delegate = await setup(t, { permission: "send_on_behalf" });
	assert.deepEqual((await delegate.update("a1", { "keywords/$answered": true })).updated, { a1: null });
	assert.deepEqual((await delegate.update("a1", { "keywords/$flagged": true })).updated, { a1: null });
	assert.deepEqual({ ...delegate.flags("a1") }, { answered: 1, forwarded: 0 });
});

test("flag keywords count toward maxKeywordsPerEmail", async (t) => {
	const { sqlite, update } = await setup(t);
	for (let index = 0; index < 100; index += 1) {
		sqlite.prepare("INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES (?, 'admin', 'mb-team', ?, '#2563eb', ?, 0, 1)").run(`l${index}`, `Label ${index}`, `kw-${index}`);
		sqlite.prepare("INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES (?, 'a1', 'mb-team', 1)").run(`l${index}`);
	}
	const result = await update("a1", { "keywords/$answered": true });
	assert.equal(result.notUpdated.a1?.type, "tooManyKeywords");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM message_flags").get().n, 0);
});

test("Email/query filters and sorts by $answered and $forwarded, including thread conditions", async (t) => {
	const { update, query, one } = await setup(t);
	await update("a1", { "keywords/$answered": true });
	assert.deepEqual(await query({ filter: { hasKeyword: "$answered" } }), ["a1"]);
	assert.deepEqual(await query({ filter: { notKeyword: "$answered" } }), ["a2", "b1"]);
	assert.deepEqual(await query({ filter: { someInThreadHaveKeyword: "$answered" } }), ["a1", "a2"]);
	assert.deepEqual(await query({ filter: { allInThreadHaveKeyword: "$answered" } }), []);
	assert.deepEqual(await query({ filter: { noneInThreadHaveKeyword: "$answered" } }), ["b1"]);
	await update("a2", { "keywords/$answered": true });
	assert.deepEqual(await query({ filter: { allInThreadHaveKeyword: "$answered" } }), ["a1", "a2"]);

	await update("a1", { "keywords/$forwarded": true });
	assert.deepEqual(await query({ filter: { hasKeyword: "$forwarded" } }), ["a1"]);
	assert.deepEqual(await query({ filter: { notKeyword: "$forwarded" } }), ["a2", "b1"]);
	assert.deepEqual(await query({ filter: { someInThreadHaveKeyword: "$forwarded" } }), ["a1", "a2"]);
	assert.deepEqual(await query({ filter: { noneInThreadHaveKeyword: "$forwarded" } }), ["b1"]);
	assert.deepEqual(await query({ filter: { allInThreadHaveKeyword: "$forwarded" } }), []);

	const byAnswered = await one("Email/query", { sort: [{ property: "hasKeyword", keyword: "$answered", isAscending: false }] });
	assert.equal(byAnswered.ids.at(-1), "b1");
	const byForwardedAsc = await one("Email/query", { sort: [{ property: "hasKeyword", keyword: "$forwarded", isAscending: true }] });
	assert.equal(byForwardedAsc.ids.at(-1), "a1");
	const byThread = await one("Email/query", { sort: [{ property: "someInThreadHaveKeyword", keyword: "$forwarded", isAscending: false }] });
	assert.equal(byThread.ids.at(-1), "b1");
	const byAll = await one("Email/query", { sort: [{ property: "allInThreadHaveKeyword", keyword: "$answered", isAscending: false }] });
	assert.equal(byAll.ids.at(-1), "b1");
});

test("flag changes reach Email/changes and the change log", async (t) => {
	const { sqlite, call, update, state } = await setup(t);
	const before = await state();
	const changed = await call([[ "Email/changes", { sinceState: before }, "ch" ]]);
	assert.deepEqual(changed.methodResponses[0][1].updated, []);
	const response = await update("a1", { "keywords/$answered": true });
	assert.deepEqual(response.updated, { a1: null });
	const changes = (await call([["Email/changes", { sinceState: before }, "ch"]])).methodResponses[0][1];
	assert.deepEqual(changes.updated, ["a1"]);
	assert.notEqual(changes.newState, before);
	assert.ok(sqlite.prepare("SELECT 1 FROM jmap_changes WHERE object_id = 'a1' AND change = 'updated'").get());
	const row = sqlite.prepare("SELECT answered FROM message_flags WHERE message_id = 'a1'").get();
	assert.equal(row.answered, 1);
});

test("...but a flag change on a no-op update writes no change record", async (t) => {
	const { sqlite, update } = await setup(t);
	await update("a1", { "keywords/$answered": true });
	const count = () => sqlite.prepare("SELECT count(*) AS n FROM jmap_changes WHERE object_id = 'a1'").get().n;
	const before = count();
	await update("a1", { "keywords/$answered": true });
	assert.equal(count(), before);
	await update("a1", { keywords: { $seen: false } });
	const afterClear = count();
	await update("a1", { keywords: { $seen: false } });
	assert.equal(count(), afterClear);
});

test("old database without the flags table keeps Email, query and draft creation working", async (t) => {
	const { sqlite, one, keywords, update, query, flags } = await setup(t, { migrated: false });
	assert.equal(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message_flags'").get(), undefined);
	assert.deepEqual(await keywords("a1"), []);
	assert.deepEqual(await query({ filter: { hasKeyword: "$answered" } }), []);
	assert.deepEqual(await query({ filter: { notKeyword: "$answered" } }), ["a1", "a2", "b1"]);
	assert.deepEqual((await update("a1", { "keywords/$answered": true })).updated, { a1: null });
	assert.equal(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message_flags'").get(), undefined);
	const created = await one("Email/set", { create: { d: {
		mailboxIds: { [DRAFTS]: true },
		from: [{ email: "team@example.com" }],
		to: [{ email: "friend@example.net" }],
		subject: "Draft",
		keywords: { $answered: true },
		bodyValues: { t: { value: "body" } },
		textBody: [{ partId: "t" }],
	} } });
	assert.ok(created.created.d.id);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE subject = 'Draft'").get().n, 1);
});

test("the server capability names Hyprflare and the Email app version; both labels names work", async (t) => {
	const { env, db } = await setup(t);
	const session = await app.buildSession({ env, db, accountId: "delegate", origin: "http://localhost", createdIds: {}, auth: { userId: "delegate", email: "delegate@example.com", user: { id: "delegate", email: "delegate@example.com", role: "user" }, scopes: ["jmap"], mailboxIds: null } }, "s");
	assert.deepEqual(session.capabilities[app.CAPABILITY_SERVER], { name: "Hyprflare", version: packageVersion });
	assert.equal(app.SUPPORTED_CAPABILITIES.has(app.CAPABILITY_SERVER), true);
	for (const capability of [app.CAPABILITY_LABELS, app.CAPABILITY_LABELS_DEPRECATED, app.CAPABILITY_SERVER]) {
		assert.equal(typeof session.capabilities[capability] !== "undefined" || capability === app.CAPABILITY_SERVER, true, capability);
		assert.deepEqual(app.validateRequest({ using: USING.concat(capability), methodCalls: [["Core/echo", {}, "c"]] }).using.includes(capability), true);
	}
	for (const capability of [app.CAPABILITY_LABELS, app.CAPABILITY_LABELS_DEPRECATED]) {
		assert.ok(session.capabilities[capability]);
		assert.ok(session.accounts.delegate.accountCapabilities[capability]);
		assert.equal(session.primaryAccounts[capability], "delegate");
	}
});
