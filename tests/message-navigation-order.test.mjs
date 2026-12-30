import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "../../../tests/helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("message-navigation-order", `
	export { GET as list } from "./extensions/plugin-app-email/src/routes/messages/route.ts";
	export { GET as navigation } from "./extensions/plugin-app-email/src/routes/messages/navigation/route.ts";
	export { getMessageQueryParams } from "./src/hooks/utils.ts";
`, { mocks: { "@/lib/auth/cookies": "export async function getCurrentUser(){return {id:'delegate',email:'delegate@example.com',role:'user'}}" } });

const seed = `${sharedMailboxSeed("full_access")}
	INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('orders', 'admin', 'mb-team', 'Orders', '#2563eb', 'orders', 0, 1);
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, starred, private_draft, thread_id, created_at) VALUES
		('a', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Alpha', 'received', 0, 0, 0, 'ta', 60),
		('b', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Beta', 'received', 1, 0, 0, 'tb', 50),
		('c1', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Gamma one', 'received', 0, 0, 0, 'tc', 40),
		('c2', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Gamma two', 'received', 1, 0, 0, 'tc', 30),
		('c3', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Gamma three', 'received', 1, 0, 0, 'tc', 20),
		('d', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Delta', 'received', 0, 0, 0, 'td', 10);
	INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES ('orders', 'c1', 'mb-team', 1), ('orders', 'c2', 'mb-team', 1), ('orders', 'c3', 'mb-team', 1);
`;

async function setup(t) {
	const { env, sqlite } = await newDatabase(t, seed);
	globalThis.__mailflareNodeEnv = env;
	t.after(() => delete globalThis.__mailflareNodeEnv);
	const get = async (handler, path) => {
		const response = await handler(new Request(`http://localhost${path}`), {});
		assert.equal(response.status, 200, path);
		return response.json();
	};
	return {
		database: sqlite,
		nav: (query) => get(app.navigation, `/api/messages/navigation?${query}`),
		list: (query) => get(app.list, `/api/messages?${query}`),
	};
}

test("navigation reports list order and the whole-list position for an older client", async (t) => {
	const { nav } = await setup(t);
	const all = await nav("folder=inbox&mailboxId=mb-team&around=b");
	assert.deepEqual(all.messages.map((row) => row.id), ["a", "b", "c1", "c2", "c3", "d"]);
	assert.equal(all.total, 6);
	assert.equal(all.position, 2);
});

test("the opened unread mail stays in the unread filter's navigation with keep, and older clients keep the strict default", async (t) => {
	const { nav, database } = await setup(t);
	database.exec("UPDATE messages SET read = 1 WHERE id = 'a'");
	const strict = await nav("folder=inbox&mailboxId=mb-team&filter=unread&around=a");
	assert.deepEqual(strict.messages.map((row) => row.id), ["c1", "d"], "without keep the read message is gone");
	assert.equal(strict.position, undefined, "older clients get no anchor position when it no longer matches");
	const kept = await nav("folder=inbox&mailboxId=mb-team&filter=unread&around=a&keep=a");
	assert.deepEqual(kept.messages.map((row) => row.id), ["a", "c1", "d"], "the opened mail keeps its place");
	assert.equal(kept.position, 1);
	assert.equal(kept.total, 3);
});

test("conversation rows act on every member even under an unread filter", async (t) => {
	const { list, nav } = await setup(t);
	const conversation = await list(app.getMessageQueryParams("inbox", "mb-team", { filter: "unread", group: "thread" }));
	assert.deepEqual(conversation.messages.map((row) => row.id), ["a", "c1", "d"]);
	const gamma = conversation.messages.find((row) => row.id === "c1");
	assert.deepEqual(gamma.threadMessageIds.toSorted(), ["c1", "c2", "c3"], "read members are part of the conversation row");

	const groupedNav = await nav("folder=inbox&mailboxId=mb-team&group=thread&around=c1");
	assert.deepEqual(groupedNav.messages.map((row) => row.id), ["a", "b", "c1", "d"]);
	assert.equal(groupedNav.position, 3);
	assert.equal(groupedNav.total, 4);
});

test("navigation follows an active search and a label page in the list's order", async (t) => {
	const { list, nav } = await setup(t);
	const searchParams = app.getMessageQueryParams("inbox", "mb-team", { query: "Gamma", group: "thread" });
	const searched = await list(searchParams);
	assert.deepEqual(searched.messages.map((row) => row.id), ["c1"]);
	const searchedNav = await nav(`folder=inbox&mailboxId=mb-team&group=thread&q=Gamma&around=c1`);
	assert.deepEqual(searchedNav.messages.map((row) => row.id), ["c1"]);
	assert.equal(searchedNav.position, 1);
	assert.equal(searchedNav.total, 1);

	const labelParams = app.getMessageQueryParams("inbox", "mb-team", { labelId: "orders", anyFolder: true, group: "thread" });
	const labelled = await list(labelParams);
	assert.deepEqual(labelled.messages.map((row) => row.id), ["c1"]);
	const labelNav = await nav("folder=inbox&mailboxId=mb-team&labelId=orders&group=thread&around=c1");
	assert.deepEqual(labelNav.messages.map((row) => row.id), ["c1"]);
	assert.equal(labelNav.position, 1);
	assert.equal(labelNav.total, 1);
});
