import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "../../../tests/helpers/real-db.mjs";

// The page of a label, its prev/next list and its badge show labelled mail wherever it is filed.
const { app, newDatabase } = await loadApp("label-page", `
	export { GET as list } from "./extensions/plugin-app-email/src/routes/messages/route.ts";
	export { GET as navigation } from "./extensions/plugin-app-email/src/routes/messages/navigation/route.ts";
	export { GET as counts } from "./extensions/plugin-app-email/src/routes/messages/counts/route.ts";
	export { getMessageQueryParams } from "./src/hooks/utils.ts";
`, { mocks: { "@/lib/auth/cookies": "export async function getCurrentUser(){return {id:'delegate',email:'delegate@example.com',role:'user'}}" } });

const seed = `${sharedMailboxSeed("full_access")}
	INSERT INTO labels (id, user_id, mailbox_id, name, color, keyword, sort_order, created_at) VALUES ('orders', 'admin', 'mb-team', 'Orders', '#2563eb', 'orders', 0, 1);
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, private_draft, thread_id, created_at) VALUES
		('in', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'S', 'received', 0, 0, 't', 2),
		('arch', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'S', 'archived', 0, 0, 't', 3),
		('out', 'delegate', 'mb-team', 'outbound', 'team@example.com', 'x@example.net', 'S', 'sent', 0, 0, 't', 4),
		('draft', 'delegate', 'mb-team', 'outbound', 'team@example.com', 'x@example.net', 'S', 'draft', 1, 1, 't', 5),
		('gone', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'S', 'trash', 0, 0, 't', 6),
		('junk', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'S', 'spam', 0, 0, 't', 7),
		('other', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'S', 'archived', 0, 0, 'u', 8);
	INSERT INTO message_labels (label_id, message_id, mailbox_id, created_at) VALUES ('orders', 'in', 'mb-team', 1), ('orders', 'arch', 'mb-team', 1), ('orders', 'out', 'mb-team', 1), ('orders', 'draft', 'mb-team', 1), ('orders', 'gone', 'mb-team', 1), ('orders', 'junk', 'mb-team', 1);
`;

test("the page of a label lists inbox, archived and sent mail, but no drafts, trash or spam", async (t) => {
	const { env } = await newDatabase(t, seed);
	globalThis.__mailflareNodeEnv = env;
	t.after(() => delete globalThis.__mailflareNodeEnv);
	const get = async (handler, path) => {
		const response = await handler(new Request(`http://localhost${path}`), {});
		assert.equal(response.status, 200, path);
		return response.json();
	};
	const listed = await get(app.list, `/api/messages?${app.getMessageQueryParams("inbox", "mb-team", { labelId: "orders", anyFolder: true })}`);
	assert.deepEqual(listed.messages.map((message) => message.id), ["out", "arch", "in"]);
	assert.deepEqual(
		listed.messages.map((message) => [message.id, message.inboundMessageIds, message.inInbox]),
		[["out", [], false], ["arch", ["arch"], false], ["in", ["in"], true]],
		"each row carries its inbound ids and whether one is in the inbox",
	);
	const conversation = await get(app.list, `/api/messages?${app.getMessageQueryParams("inbox", "mb-team", { labelId: "orders", group: "thread", anyFolder: true })}`);
	assert.deepEqual(conversation.messages.map((message) => message.threadMessageIds.toSorted()), [["arch", "in", "out"]]);
	assert.deepEqual(conversation.messages[0].inboundMessageIds.toSorted(), ["arch", "in"], "sent mail is left out of the inbound ids");
	assert.equal(conversation.messages[0].inInbox, true);
	const next = await get(app.navigation, "/api/messages/navigation?folder=inbox&mailboxId=mb-team&labelId=orders");
	assert.deepEqual(next.messages.map((message) => message.id), ["out", "arch", "in"]);
	const { counts } = await get(app.counts, "/api/messages/counts?mailboxId=mb-team");
	assert.deepEqual(counts.labels.orders, { total: 3, unread: 2 }, "sent mail is never unread");
	const inbox = await get(app.list, `/api/messages?${app.getMessageQueryParams("inbox", "mb-team")}`);
	assert.deepEqual(inbox.messages.map((message) => message.id), ["in"]);
});

test("a label query with status=received stays the inbox and has no label facts", async (t) => {
	const { env } = await newDatabase(t, seed);
	globalThis.__mailflareNodeEnv = env;
	t.after(() => delete globalThis.__mailflareNodeEnv);
	const legacy = app.getMessageQueryParams("inbox", "mb-team", { labelId: "orders" });
	assert.equal(legacy.get("direction"), "inbound", "without anyFolder the inbox filter stays");
	assert.equal(legacy.get("status"), "received");
	const anywhere = app.getMessageQueryParams("inbox", "mb-team", { labelId: "orders", anyFolder: true });
	assert.equal(anywhere.get("direction"), null);
	assert.equal(anywhere.get("status"), null);

	const response = await app.list(new Request(`http://localhost/api/messages?${legacy}`), {});
	assert.equal(response.status, 200);
	const { messages } = await response.json();
	assert.deepEqual(messages.map((message) => message.id), ["in"]);
	assert.equal("inboundMessageIds" in messages[0], false);
	assert.equal("inInbox" in messages[0], false);
});
