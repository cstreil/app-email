import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "../../../tests/helpers/real-db.mjs";

const mocks = {
	"@/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
	"@/lib/cloudflare": "export function getEnv(){return globalThis.jmapEnv}",
	"@/lib/api/key-auth": `
		export async function authenticateApiRequest(){ return globalThis.jmapAuth ?? null }
		export function hasScope(scopes, scope){ return scopes.includes(scope) }
		export async function authenticateApiKeyValue(){ return null }`,
};
const { app, newDatabase } = await loadApp("jmap-push", `
	export { handleJmapRequest } from "./extensions/plugin-app-email/src/jmap/handler.ts";
	export { mailboxGet, mailboxQuery } from "./extensions/plugin-app-email/src/jmap/mailboxes.ts";
	export { emailChanges, emailGet, emailQuery, emailSet } from "./extensions/plugin-app-email/src/jmap/emails.ts";
	export { labelChanges, labelGet } from "./extensions/plugin-app-email/src/jmap/labels-methods.ts";
	export { processRequest } from "./extensions/plugin-app-email/src/jmap/processor.ts";
	export { applyMessageActionForUser, undoMessageActionForUser } from "./src/lib/messages/actions/service.ts";
`, { mocks });
const triggers = readFileSync(new URL("../migrations/sqlite/0003_jmap_message_labels.sql", import.meta.url), "utf8").split("--> statement-breakpoint");

const TEAM = "mb-team";
const INBOX = `${TEAM}~inbox`;
const FOLDER = `${TEAM}~f~f-client`;

const seed = `${sharedMailboxSeed("full_access")}
	INSERT INTO folders (id, user_id, mailbox_id, name, color, parent_id, sort_order, created_at) VALUES ('f-client', 'admin', 'mb-team', 'Client', '#2563eb', NULL, 0, 1);
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, private_draft, created_at) VALUES
		('m1', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Hello', 'received', 0, 0, 2),
		('m2', 'admin', 'mb-team', 'inbound', 'y@example.net', 'team@example.com', 'Other', 'received', 0, 0, 3);
`;

async function setup(t) {
	const { env, db, sqlite } = await newDatabase(t, seed);
	env.CF_TOKEN = "test-secret";
	for (const statement of triggers) if (statement.trim()) sqlite.exec(statement);
	globalThis.jmapEnv = env;
	globalThis.jmapAuth = { userId: "delegate", email: "delegate@example.com", user: { id: "delegate", email: "delegate@example.com", role: "user" }, scopes: ["jmap"], mailboxIds: null };
	const ctx = () => ({
		env, db, accountId: "delegate", origin: "https://mail.example.com", createdIds: {}, memo: undefined,
		auth: globalThis.jmapAuth,
	});
	const one = async (name, args, using = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "https://streil.me/jmap/labels"]) => {
		const response = await app.processRequest(ctx(), { using, methodCalls: [[name, args, "c"]] });
		return response.methodResponses[0][1];
	};
	const state = async () => (await one("Email/get", { ids: [] })).state;
	const open = async (query) => {
		const response = await app.handleJmapRequest(new Request(`https://mail.example.com/jmap/eventsource?${query}`, { headers: { Authorization: "Bearer good" } }), env);
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		const next = async () => {
			while (!buffer.includes("\n\n")) {
				const chunk = await reader.read();
				if (chunk.done) return buffer.trim() ? buffer.trim() : null;
				buffer += decoder.decode(chunk.value, { stream: true });
			}
			const index = buffer.indexOf("\n\n");
			const raw = buffer.slice(0, index);
			buffer = buffer.slice(index + 2);
			return raw;
		};
		const close = async () => {
			await reader.cancel().catch(() => undefined);
		};
		return { response, next, close };
	};
	const flush = async () => {
		await new Promise((resolve) => setImmediate(resolve));
		await new Promise((resolve) => setImmediate(resolve));
	};
	return { env, db, sqlite, ctx, one, state, open, flush };
}

function parseEvent(raw) {
	const lines = raw.split("\n");
	const event = lines.find((line) => line.startsWith("event: "))?.slice("event: ".length);
	const data = JSON.parse(lines.find((line) => line.startsWith("data: "))?.slice("data: ".length) ?? "null");
	return { event, data };
}

test("a real client sequence: session, mailboxes, query, move, undo, label, changes, push", async (t) => {
	const fixture = await setup(t);
	const sessionResponse = await app.handleJmapRequest(new Request("https://mail.example.com/jmap/session", { headers: { Authorization: "Bearer good" } }), fixture.env);
	const session = await sessionResponse.json();
	assert.equal(session.accounts.delegate.accountCapabilities["urn:ietf:params:jmap:mail"].maxMailboxesPerEmail, 1);
	assert.equal(session.accounts.delegate.accountCapabilities["urn:ietf:params:jmap:mail"].maxMailboxDepth, 11);
	assert.equal(session.capabilities["https://streil.me/jmap/labels"] != null, true);
	// The real Contacts area registers through jmap.areas and uses the same host.
	assert.equal(session.capabilities["urn:ietf:params:jmap:contacts"] != null, true);
	assert.equal(session.accounts.delegate.accountCapabilities["urn:ietf:params:jmap:contacts"].maxAddressBooksPerCard, 1);
	const book = await fixture.one("AddressBook/get", {});
	assert.equal(book.list.length, 1);
	assert.equal(book.list[0].id, "card-delegate");
	const createdCard = await fixture.one("ContactCard/set", { create: { c1: { name: { full: "Ada Lovelace" }, emails: { e1: { address: "ada@example.net" } } } } });
	assert.ok(createdCard.created.c1.id);
	const card = await fixture.one("ContactCard/get", { ids: [createdCard.created.c1.id] });
	assert.equal(card.list[0].emails.e1.address, "ada@example.net");

	const mailboxes = await fixture.one("Mailbox/get", {});
	const folder = mailboxes.list.find((item) => item.id === FOLDER);
	assert.equal(folder.parentId, TEAM);
	assert.equal(folder.role, null);
	const query = await fixture.one("Email/query", { filter: { inMailbox: INBOX } });
	assert.deepEqual(query.ids.sort(), ["m1", "m2"]);

	let since = await fixture.state();
	const moved = await fixture.one("Email/set", { update: { m1: { [`mailboxIds/${FOLDER}`]: true, [`mailboxIds/${INBOX}`]: null } } });
	assert.deepEqual(moved.updated, { m1: null });
	assert.deepEqual(Object.keys((await fixture.one("Email/get", { ids: ["m1"], properties: ["mailboxIds"] })).list[0].mailboxIds), [FOLDER]);
	// Undo by a client patch back to the inbox.
	await fixture.one("Email/set", { update: { m1: { [`mailboxIds/${INBOX}`]: true, [`mailboxIds/${FOLDER}`]: null } } });
	assert.deepEqual(Object.keys((await fixture.one("Email/get", { ids: ["m1"], properties: ["mailboxIds"] })).list[0].mailboxIds), [INBOX]);
	// Undo through the web action undo record.
	const user = { id: "delegate", email: "delegate@example.com", role: "user" };
	const applied = await app.applyMessageActionForUser(fixture.env, user, { action: "folder", messageIds: ["m1"], folderId: "f-client" });
	assert.ok(applied.undoToken);
	await app.undoMessageActionForUser(fixture.env, user, applied.undoToken);
	assert.deepEqual(Object.keys((await fixture.one("Email/get", { ids: ["m1"], properties: ["mailboxIds"] })).list[0].mailboxIds), [INBOX]);
	const afterUndo = await fixture.one("Email/changes", { sinceState: since });
	assert.ok(afterUndo.updated.includes("m1"));

	since = await fixture.state();
	const labelled = await fixture.one("Email/set", { update: { m1: { "keywords/client-2026": true } } });
	assert.deepEqual(labelled.updated, { m1: null });
	const label = (await fixture.one("Label/get", {})).list.find((item) => item.keyword === "client-2026");
	assert.ok(label);
	const emails = await fixture.one("Email/changes", { sinceState: since });
	assert.deepEqual(emails.updated, ["m1"]);
	const labels = await fixture.one("Label/changes", { sinceState: since });
	assert.ok(labels.created.includes(label.id));

	// Push: the label/move change is visible on the EventSource within about two seconds.
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const stream = await fixture.open("types=Email,Label&ping=0");
	assert.equal(stream.response.status, 200);
	const initial = parseEvent(await stream.next());
	assert.equal(initial.event, "state");
	assert.deepEqual(Object.keys(initial.data.changed.delegate).sort(), ["Email", "Label"]);
	await fixture.one("Email/set", { update: { m1: { [`mailboxIds/${FOLDER}`]: true, [`mailboxIds/${INBOX}`]: null } } });
	t.mock.timers.tick(2000);
	await fixture.flush();
	const pushed = parseEvent(await stream.next());
	assert.equal(pushed.event, "state");
	assert.deepEqual(Object.keys(pushed.data.changed.delegate).sort(), ["Email", "Label"]);
	assert.notEqual(pushed.data.changed.delegate.Email, initial.data.changed.delegate.Email);
	await stream.close();
});

test("the event source respects types: Label only when asked, and default types include visible areas", async (t) => {
	const fixture = await setup(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const defaults = await fixture.open("ping=0");
	const defaultEvent = parseEvent(await defaults.next());
	assert.deepEqual(Object.keys(defaultEvent.data.changed.delegate).sort(), ["AddressBook", "ContactCard", "Email", "Mailbox", "Thread"]);
	assert.equal("Label" in defaultEvent.data.changed.delegate, false);
	await defaults.close();

	const onlyEmail = await fixture.open("types=Email&ping=0");
	const emailEvent = parseEvent(await onlyEmail.next());
	assert.deepEqual(Object.keys(emailEvent.data.changed.delegate), ["Email"]);
	await onlyEmail.close();

	const asked = await fixture.open("types=Email,Label&ping=0");
	const askedEvent = parseEvent(await asked.next());
	assert.deepEqual(Object.keys(askedEvent.data.changed.delegate).sort(), ["Email", "Label"]);
	await asked.close();

	const onlyLabel = await fixture.open("types=Label&ping=0");
	const onlyLabelEvent = parseEvent(await onlyLabel.next());
	assert.deepEqual(Object.keys(onlyLabelEvent.data.changed.delegate), ["Label"]);
	await onlyLabel.close();

	const all = await fixture.open("types=*&ping=0");
	const allEvent = parseEvent(await all.next());
	assert.deepEqual(Object.keys(allEvent.data.changed.delegate).sort(), ["AddressBook", "ContactCard", "Email", "Label", "Mailbox", "Thread"]);
	await all.close();

	// A label change reaches the event source within a poll; default clients get no Label key.
	const plain = await fixture.open("ping=0");
	parseEvent(await plain.next());
	const labelsOnly = await fixture.open("types=Email,Label&ping=0");
	parseEvent(await labelsOnly.next());
	await fixture.one("Email/set", { update: { m1: { "keywords/label-2026": true } } });
	t.mock.timers.tick(2000);
	await fixture.flush();
	const plainChange = parseEvent(await plain.next());
	assert.equal(plainChange.event, "state");
	assert.equal("Label" in plainChange.data.changed.delegate, false);
	const labelledChange = parseEvent(await labelsOnly.next());
	assert.equal(labelledChange.event, "state");
	assert.ok("Label" in labelledChange.data.changed.delegate);
	await plain.close();
	await labelsOnly.close();
});

test("closeafter=state ends the stream after the state event", async (t) => {
	const fixture = await setup(t);
	const stream = await fixture.open("types=Email&closeafter=state&ping=0");
	const event = parseEvent(await stream.next());
	assert.equal(event.event, "state");
	assert.equal(await stream.next(), null);
});

test("ping events follow the requested interval and ping=0 sends none", async (t) => {
	const fixture = await setup(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const stream = await fixture.open("types=Email&ping=10");
	parseEvent(await stream.next());
	for (let step = 0; step < 5; step += 1) {
		t.mock.timers.tick(2000);
		await fixture.flush();
	}
	const ping = parseEvent(await stream.next());
	assert.equal(ping.event, "ping");
	assert.deepEqual(ping.data, { interval: 10 });
	await stream.close();

	const silent = await fixture.open("types=Email&ping=0");
	parseEvent(await silent.next());
	for (let step = 0; step < 6; step += 1) {
		t.mock.timers.tick(2000);
		await fixture.flush();
	}
	await fixture.one("Email/set", { update: { m2: { "keywords/$seen": true } } });
	t.mock.timers.tick(2000);
	await fixture.flush();
	const state = parseEvent(await silent.next());
	assert.equal(state.event, "state", "no ping was queued before the change event");
	await silent.close();
});

test("idle polling runs one cheap change-log probe per tick, not message scans", async (t) => {
	const fixture = await setup(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const statements = [];
	const originalPrepare = fixture.env.DB.prepare.bind(fixture.env.DB);
	fixture.env.DB.prepare = (sql) => {
		statements.push(sql);
		return originalPrepare(sql);
	};
	const stream = await fixture.open("types=Email&ping=0");
	parseEvent(await stream.next());
	statements.length = 0;
	t.mock.timers.tick(2000);
	await fixture.flush();
	t.mock.timers.tick(2000);
	await fixture.flush();
	assert.ok(statements.length >= 2 && statements.length <= 4, `statements: ${statements.length}`);
	assert.ok(statements.every((sql) => /max\(seq\)\s+FROM\s+jmap_changes/i.test(sql)), statements.join("\n"));
	assert.equal(statements.some((sql) => /from\s+"?messages"?/i.test(sql)), false);
	fixture.env.DB.prepare = originalPrepare;
	await stream.close();
});

test("a stream closes cleanly after its query budget and waits to be reconnected", async (t) => {
	const fixture = await setup(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	// crypto.subtle.digest runs on libuv's thread pool and can outlast a few event-loop turns under load.
	// Resolving it in a microtask keeps every mock timer tick complete before the next one runs.
	const digest = crypto.subtle.digest;
	Object.defineProperty(crypto.subtle, "digest", {
		configurable: true,
		value: async () => new ArrayBuffer(32),
	});
	t.after(() => { Object.defineProperty(crypto.subtle, "digest", { configurable: true, value: digest }); });
	const stream = await fixture.open("types=Email&ping=0");
	parseEvent(await stream.next());
	const closed = stream.next();
	let closedSeen = false;
	closed.then(() => { closedSeen = true; });
	for (let tick = 0; tick < 1200 && !closedSeen; tick += 1) {
		t.mock.timers.tick(2000);
		await fixture.flush();
	}
	assert.equal(closedSeen, true, "the stream closed after its query budget");
	assert.equal(await closed, null, "the stream closed cleanly after the query budget");
});

test("a failing emit ends the stream cleanly instead of hanging", async (t) => {
	const fixture = await setup(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const stream = await fixture.open("types=Email&ping=0");
	parseEvent(await stream.next());
	const warn = console.error;
	console.error = () => {};
	t.after(() => (console.error = warn));
	fixture.env.DB.prepare = () => {
		throw new Error("database down");
	};
	t.mock.timers.tick(2000);
	await fixture.flush();
	assert.equal(await stream.next(), null);
});
