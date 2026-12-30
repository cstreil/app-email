import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "../../../tests/helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("message-list-filter", `
	export { GET as list } from "./extensions/plugin-app-email/src/routes/messages/route.ts";
	export { GET as navigation } from "./extensions/plugin-app-email/src/routes/messages/navigation/route.ts";
	export { GET as counts } from "./extensions/plugin-app-email/src/routes/messages/counts/route.ts";
	export { getMessageQueryParams } from "./src/hooks/utils.ts";
`, { mocks: { "@/lib/auth/cookies": "export async function getCurrentUser(){return {id:'delegate',email:'delegate@example.com',role:'user'}}" } });

const seed = `${sharedMailboxSeed("full_access")}
	INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('orders', 'admin', 'mb-team', 'Orders', '#2563eb', 'orders', 0, 1);
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, starred, private_draft, thread_id, created_at) VALUES
		('m1', 'admin', 'mb-team', 'inbound', 'anna@example.net', 'team@example.com', 'Invoice January', 'received', 0, 1, 0, 't1', 60),
		('m2', 'admin', 'mb-team', 'inbound', 'news@example.net', 'team@example.com', 'Newsletter', 'received', 1, 0, 0, 't2', 50),
		('m3', 'admin', 'mb-team', 'inbound', 'bob@example.net', 'team@example.com', 'Invoice February', 'received', 0, 0, 0, 't3', 40),
		('m4', 'admin', 'mb-team', 'inbound', 'cara@example.net', 'team@example.com', 'Trip planning', 'received', 1, 1, 0, 't4', 30),
		('m5', 'admin', 'mb-team', 'inbound', 'anna@example.net', 'team@example.com', 'Old invoice', 'archived', 0, 1, 0, 't5', 20),
		('m6', 'admin', 'mb-team', 'inbound', 'anna@example.net', 'team@example.com', 'Another invoice', 'received', 0, 1, 0, 't6', 10);
	INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES ('orders', 'm1', 'mb-team', 1), ('orders', 'm5', 'mb-team', 1);
`;

async function setup(t) {
	const { env } = await newDatabase(t, seed);
	globalThis.__mailflareNodeEnv = env;
	t.after(() => delete globalThis.__mailflareNodeEnv);
	const get = async (handler, path) => {
		const response = await handler(new Request(`http://localhost${path}`), {});
		assert.equal(response.status, 200, path);
		return response.json();
	};
	return { get };
}

test("getMessageQueryParams carries filter without changing legacy read or starred parameters", () => {
	const params = app.getMessageQueryParams("inbox", "mb-team", { filter: "unread" });
	assert.equal(params.get("filter"), "unread");
	assert.equal(params.get("read"), null);
	const starred = app.getMessageQueryParams("inbox", "mb-team", { filter: "starred" });
	assert.equal(starred.get("filter"), "starred");
	assert.equal(starred.get("starred"), null);
	assert.equal(app.getMessageQueryParams("starred", "mb-team").get("starred"), "true");
});

test("the unread filter combines with the inbox, totals and paging", async (t) => {
	const { get } = await setup(t);
	const first = await get(app.list, `/api/messages?${app.getMessageQueryParams("inbox", "mb-team", { filter: "unread", limit: 2 })}`);
	assert.deepEqual(first.messages.map((message) => message.id), ["m1", "m3"]);
	assert.equal(first.total, 3);
	assert.equal(first.messageTotal, 3);
	assert.equal(first.limit, 2);
	const second = await get(app.list, `/api/messages?${app.getMessageQueryParams("inbox", "mb-team", { filter: "unread", limit: 2, offset: 2 })}`);
	assert.deepEqual(second.messages.map((message) => message.id), ["m6"]);
	assert.equal(second.offset, 2);
	const all = await get(app.list, `/api/messages?${app.getMessageQueryParams("inbox", "mb-team")}`);
	assert.deepEqual(all.messages.map((message) => message.id), ["m1", "m2", "m3", "m4", "m6"]);
});

test("the starred filter stays inside the folder and combines with search", async (t) => {
	const { get } = await setup(t);
	const starred = await get(app.list, `/api/messages?${app.getMessageQueryParams("inbox", "mb-team", { filter: "starred" })}`);
	assert.deepEqual(starred.messages.map((message) => message.id), ["m1", "m4", "m6"]);
	assert.equal(starred.total, 3);
	const searched = await get(app.list, `/api/messages?${app.getMessageQueryParams("inbox", "mb-team", { filter: "starred", query: "invoice" })}`);
	assert.deepEqual(searched.messages.map((message) => message.id), ["m1", "m6"]);
	assert.equal(searched.total, 2);
	const unreadSearch = await get(app.list, `/api/messages?${app.getMessageQueryParams("inbox", "mb-team", { filter: "unread", query: "invoice" })}`);
	assert.deepEqual(unreadSearch.messages.map((message) => message.id), ["m1", "m3", "m6"]);
});

test("the filter combines with a label page and keeps its inbox facts", async (t) => {
	const { get } = await setup(t);
	const labelled = await get(app.list, `/api/messages?${app.getMessageQueryParams("inbox", "mb-team", { labelId: "orders", anyFolder: true, filter: "unread" })}`);
	assert.deepEqual(labelled.messages.map((message) => message.id), ["m1", "m5"]);
	assert.deepEqual(labelled.messages.map((message) => [message.id, message.inInbox, message.inboundMessageIds]), [
		["m1", true, ["m1"]],
		["m5", false, ["m5"]],
	]);
	assert.equal(labelled.total, 2);
});

test("navigation stays inside the filtered and searched list", async (t) => {
	const { get } = await setup(t);
	const unread = await get(app.navigation, "/api/messages/navigation?folder=inbox&mailboxId=mb-team&filter=unread");
	assert.deepEqual(unread.messages.map((message) => message.id), ["m1", "m3", "m6"]);
	const starred = await get(app.navigation, "/api/messages/navigation?folder=inbox&mailboxId=mb-team&filter=starred");
	assert.deepEqual(starred.messages.map((message) => message.id), ["m1", "m4", "m6"]);
	const searched = await get(app.navigation, `/api/messages/navigation?folder=inbox&mailboxId=mb-team&filter=starred&${new URLSearchParams({ q: "invoice" })}`);
	assert.deepEqual(searched.messages.map((message) => message.id), ["m1", "m6"]);
	const legacy = await get(app.navigation, "/api/messages/navigation?folder=inbox&mailboxId=mb-team");
	assert.deepEqual(legacy.messages.map((message) => message.id), ["m1", "m2", "m3", "m4", "m6"], "older clients keep the unfiltered list");
});
