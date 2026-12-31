import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "../../../tests/helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("jmap-mailboxes", `
	export { mailboxChanges, mailboxGet, mailboxQuery, mailboxSet } from "./extensions/plugin-app-email/src/jmap/mailboxes.ts";
	export { emailSet } from "./extensions/plugin-app-email/src/jmap/emails.ts";
	export { processRequest } from "./extensions/plugin-app-email/src/jmap/processor.ts";
	export { buildSession } from "./extensions/plugin-app-email/src/jmap/session.ts";
	export { CAPABILITY_LABELS, CAPABILITY_MAIL } from "./extensions/plugin-app-email/src/jmap/constants.ts";
`);
const triggers = readFileSync(new URL("../migrations/sqlite/0003_jmap_message_labels.sql", import.meta.url), "utf8").split("--> statement-breakpoint");

const TEAM = "mb-team";
const ACCOUNT = "mb-team";
const INBOX = `${TEAM}~inbox`;

const seed = `
	INSERT INTO folders (id, user_id, mailbox_id, name, color, parent_id, sort_order, created_at) VALUES
		('f-work', 'admin', 'mb-team', 'Work', '#2563eb', NULL, 5, 1),
		('f-tax', 'admin', 'mb-team', 'Tax', '#dc2626', 'f-work', 2, 1);
	INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, folder_id, read, thread_id, created_at) VALUES
		('m-inbox', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Inbox', 'received', NULL, 0, 't-in', 2),
		('m-work', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Work', 'received', 'f-work', 1, 't-w', 3),
		('m-tax', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Tax', 'received', 'f-tax', 0, 't-w', 4);
`;

async function setup(t, { permission = "full_access", extra = "", mailboxIds = null, user = "delegate" } = {}) {
	const { env, db, sqlite } = await newDatabase(t, sharedMailboxSeed(permission) + seed + extra);
	for (const statement of triggers) if (statement.trim()) sqlite.exec(statement);
	const ctx = () => ({
		env, db, accountId: user, origin: "http://localhost", createdIds: {}, memo: undefined,
		auth: { userId: user, user: { id: user, email: `${user}@example.com`, role: "user" }, scopes: ["jmap"], mailboxIds },
	});
	const one = async (name, args, using = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"]) => {
		const response = await app.processRequest(ctx(), { using, methodCalls: [[name, args, "c"]] });
		return response.methodResponses[0][1];
	};
	const state = async () => (await one("Mailbox/get", {})).state;
	return { env, db, sqlite, ctx, one, state };
}

test("the session reports the real mailbox limits and the labels capability in both capabilities objects", async (t) => {
	const { ctx } = await setup(t, { permission: "read_only" });
	const session = await app.buildSession(ctx(), "state-1");
	assert.equal(session.capabilities[app.CAPABILITY_LABELS] != null, true);
	assert.equal(session.accounts.delegate.accountCapabilities[app.CAPABILITY_LABELS] != null, true);
	assert.equal(session.primaryAccounts[app.CAPABILITY_LABELS], "delegate");
	assert.equal(session.accounts.delegate.accountCapabilities[app.CAPABILITY_MAIL].maxMailboxDepth, 11);
	assert.equal(session.accounts.delegate.accountCapabilities[app.CAPABILITY_MAIL].maxMailboxesPerEmail, 1);
	assert.equal(session.accounts.delegate.accountCapabilities[app.CAPABILITY_MAIL].mayCreateTopLevelMailbox, false);
	assert.equal(session.accounts.delegate.accountCapabilities[app.CAPABILITY_MAIL].emailQuerySortOptions.includes("hasKeyword"), true);
});

test("Mailbox/get returns nested folders with parentId, stored sortOrder, role, rights and counts", async (t) => {
	const { one } = await setup(t);
	const list = (await one("Mailbox/get", {})).list;
	const byId = new Map(list.map((mailbox) => [mailbox.id, mailbox]));
	const accountMailbox = byId.get(ACCOUNT);
	assert.equal(accountMailbox.parentId, null);
	assert.equal(accountMailbox.role, null);
	assert.equal(accountMailbox.totalEmails, 3);

	const work = byId.get(`${TEAM}~f~f-work`);
	assert.deepEqual(
		{ parentId: work.parentId, sortOrder: work.sortOrder, role: work.role, totalEmails: work.totalEmails, unreadEmails: work.unreadEmails, totalThreads: work.totalThreads, unreadThreads: work.unreadThreads },
		{ parentId: ACCOUNT, sortOrder: 12, role: null, totalEmails: 1, unreadEmails: 0, totalThreads: 1, unreadThreads: 0 },
	);
	const tax = byId.get(`${TEAM}~f~f-tax`);
	assert.deepEqual(
		{ parentId: tax.parentId, sortOrder: tax.sortOrder, totalEmails: tax.totalEmails, unreadEmails: tax.unreadEmails },
		{ parentId: `${TEAM}~f~f-work`, sortOrder: 9, totalEmails: 1, unreadEmails: 1 },
	);
	const inbox = byId.get(INBOX);
	assert.equal(inbox.role, "inbox");
	assert.equal(inbox.parentId, ACCOUNT);
	assert.equal(inbox.totalEmails, 1);
	assert.equal(inbox.unreadEmails, 1);
	assert.equal(inbox.myRights.maySetSeen, true);
	assert.equal(work.myRights.mayCreateChild, true);
	assert.equal(work.myRights.mayRename, true);
	assert.equal(work.myRights.mayDelete, true);
	assert.equal(accountMailbox.myRights.mayRename, false);
	assert.equal(accountMailbox.myRights.mayDelete, false);
});

test("Mailbox/query filters by parentId, name, role, hasAnyRole, isSubscribed and sorts as a tree", async (t) => {
	const { one } = await setup(t);
	const ids = async (args) => (await one("Mailbox/query", args)).ids;
	const listById = new Map((await one("Mailbox/get", {})).list.map((mailbox) => [mailbox.id, mailbox]));
	assert.deepEqual(await ids({ filter: { parentId: ACCOUNT } }).then((list) => list.includes(`${TEAM}~f~f-work`) && !list.includes(`${TEAM}~f~f-tax`)), true);
	assert.deepEqual(await ids({ filter: { parentId: `${TEAM}~f~f-work` } }), [`${TEAM}~f~f-tax`]);
	assert.deepEqual(await ids({ filter: { role: "inbox" } }).then((list) => list.sort()), ["mb-delegate~inbox", INBOX].sort());
	assert.deepEqual(await ids({ filter: { role: null } }).then((list) => list.includes(`${TEAM}~f~f-work`) && list.includes(ACCOUNT)), true);
	assert.deepEqual(await ids({ filter: { hasAnyRole: true } }).then((list) => list.every((id) => id.includes("~"))), true);
	assert.deepEqual(await ids({ filter: { hasAnyRole: false } }).then((list) => list.includes(`${TEAM}~f~f-work`)), true);
	assert.deepEqual(await ids({ filter: { name: "tax" } }), [`${TEAM}~f~f-tax`]);
	assert.deepEqual(await ids({ filter: { isSubscribed: false } }), []);
	assert.deepEqual(await ids({ filter: { isSubscribed: true } }).then((list) => list.length > 0), true);

	const bySortOrder = await ids({ sort: [{ property: "sortOrder", isAscending: true }, { property: "name", isAscending: true }] });
	const orders = bySortOrder.map((id) => listById.get(id).sortOrder);
	assert.deepEqual(orders, [...orders].sort((a, b) => a - b));
	assert.deepEqual(bySortOrder.slice(0, 2).sort(), ["mb-delegate", ACCOUNT].sort());
	assert.ok(bySortOrder.indexOf(INBOX) < bySortOrder.indexOf(`${TEAM}~f~f-work`));
	const byName = await one("Mailbox/query", { filter: { parentId: ACCOUNT }, sort: [{ property: "name" }] });
	const names = byName.ids.map((id) => listById.get(id).name);
	assert.deepEqual(names, ["Archive", "Drafts", "Inbox", "Sent", "Spam", "Trash", "Work"]);
	const tree = await ids({ sort: [{ property: "sortOrder", isAscending: true }], sortAsTree: true });
	assert.ok(tree.indexOf(ACCOUNT) < tree.indexOf(`${TEAM}~f~f-work`));
	assert.ok(tree.indexOf(`${TEAM}~f~f-work`) < tree.indexOf(`${TEAM}~f~f-tax`));
	assert.ok(tree.indexOf("mb-delegate") < tree.indexOf("mb-delegate~inbox"));
	assert.deepEqual(await ids({ filter: { name: "tax" }, filterAsTree: true }), []);
});

test("Mailbox/set creates nested folders, including references to a mailbox created in the same call", async (t) => {
	const { sqlite, one } = await setup(t);
	const result = await one("Mailbox/set", {
		create: {
			child: { name: "Steuer", parentId: "#parent", sortOrder: 3 },
			parent: { name: "Finanzen", parentId: ACCOUNT, sortOrder: 9 },
		},
	});
	assert.ok(result.created?.child?.id, JSON.stringify(result));
	assert.equal(result.created.parent.parentId, ACCOUNT);
	assert.equal(result.created.child.parentId, result.created.parent.id);
	assert.equal(result.created.parent.sortOrder, 16);
	assert.equal(result.created.child.sortOrder, 10);
	const rows = sqlite.prepare("SELECT id, parent_id, sort_order FROM folders WHERE name IN ('Finanzen', 'Steuer') ORDER BY name").all();
	assert.equal(rows.length, 2);
	const childId = result.created.child.id.split("~f~")[1];
	const parentId = result.created.parent.id.split("~f~")[1];
	assert.equal(sqlite.prepare("SELECT parent_id FROM folders WHERE id = ?").get(childId).parent_id, parentId);
	assert.equal((await one("Mailbox/get", { ids: [result.created.child.id] })).list[0].name, "Steuer");

	const refused = await one("Mailbox/set", { create: { x: { name: "Top", parentId: null }, y: { name: "Other", parentId: `${TEAM}~f~missing` } } });
	assert.equal(refused.notCreated.x.type, "invalidProperties");
	assert.equal(refused.notCreated.y.type, "invalidProperties");
	assert.deepEqual(refused.notCreated.x.properties, ["parentId"]);
});

test("Mailbox/set renames, moves and sorts folders, refusing loops and system mailboxes", async (t) => {
	const { sqlite, one } = await setup(t);
	const folder = `${TEAM}~f~f-work`;
	assert.deepEqual((await one("Mailbox/set", { update: { [folder]: { name: "Arbeit", parentId: ACCOUNT, sortOrder: 1 } } })).updated, { [folder]: null });
	assert.deepEqual({ ...sqlite.prepare("SELECT name, parent_id, sort_order FROM folders WHERE id = 'f-work'").get() }, { name: "Arbeit", parent_id: null, sort_order: 1 });
	const child = `${TEAM}~f~f-tax`;
	assert.deepEqual((await one("Mailbox/set", { update: { [child]: { parentId: `${TEAM}~f~f-work` } } })).updated, { [child]: null });
	const loop = await one("Mailbox/set", { update: { [folder]: { parentId: child } } });
	assert.equal(loop.notUpdated[folder].type, "invalidProperties");
	assert.deepEqual(loop.notUpdated[folder].properties, ["parentId"]);
	const system = await one("Mailbox/set", { update: { [INBOX]: { name: "Changed" } } });
	assert.equal(system.notUpdated[INBOX].type, "forbidden");
	const cross = await one("Mailbox/set", { update: { [folder]: { parentId: `${TEAM}~f~other` } } });
	assert.equal(cross.notUpdated[folder].type, "invalidProperties");
});

test("Mailbox/set destroys a parent and its child in one call, deepest first", async (t) => {
	const { sqlite, one } = await setup(t);
	const parent = `${TEAM}~f~f-work`;
	const child = `${TEAM}~f~f-tax`;
	const result = await one("Mailbox/set", { destroy: [parent, child], onDestroyRemoveEmails: true });
	assert.deepEqual(result.destroyed.sort(), [parent, child].sort());
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM folders").get().n, 0);
	assert.deepEqual({ ...sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'm-tax'").get() }, { status: "trash", folder_id: null });
});

test("Mailbox/changes reports only changed mailboxes and honours maxChanges", async (t) => {
	const fixture = await setup(t);
	const since = await fixture.state();
	await fixture.one("Email/set", { update: { "m-inbox": { "keywords/$seen": true } } });
	const ids = new Set();
	let cursor = since;
	for (let page = 0; page < 5; page += 1) {
		const result = await fixture.one("Mailbox/changes", { sinceState: cursor, maxChanges: 1 });
		const changed = [...result.created, ...result.updated, ...result.destroyed];
		assert.ok(changed.length <= 1, `maxChanges=1 returned ${changed.length} ids`);
		for (const id of changed) ids.add(id);
		assert.deepEqual(result.updatedProperties, ["totalEmails", "unreadEmails", "totalThreads", "unreadThreads"]);
		cursor = result.newState;
		if (!result.hasMoreChanges) break;
	}
	assert.deepEqual([...ids].sort(), [ACCOUNT, INBOX].sort());
});

test("Mailbox/set destroy enforces mailboxHasChild, mailboxHasEmail and onDestroyRemoveEmails", async (t) => {
	const { sqlite, one } = await setup(t);
	const parent = `${TEAM}~f~f-work`;
	const child = `${TEAM}~f~f-tax`;
	const withChild = await one("Mailbox/set", { destroy: [parent], onDestroyRemoveEmails: true });
	assert.deepEqual(withChild.notDestroyed[parent], { type: "mailboxHasChild" });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM folders WHERE id = 'f-work'").get().n, 1);

	const refused = await one("Mailbox/set", { destroy: [child] });
	assert.deepEqual(refused.notDestroyed[child], { type: "mailboxHasEmail" });
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM messages WHERE folder_id = 'f-tax'").get().n, 1);

	const removed = await one("Mailbox/set", { destroy: [child], onDestroyRemoveEmails: true });
	assert.deepEqual(removed.destroyed, [child]);
	assert.deepEqual({ ...sqlite.prepare("SELECT status, folder_id FROM messages WHERE id = 'm-tax'").get() }, { status: "trash", folder_id: null });

	sqlite.exec("UPDATE messages SET status = 'trash', folder_id = NULL WHERE folder_id = 'f-work'");
	const empty = await one("Mailbox/set", { destroy: [parent] });
	assert.deepEqual(empty.destroyed, [parent]);
});

test("Mailbox/changes reports updatedProperties when only counts changed, and null for folder changes", async (t) => {
	const fixture = await setup(t);
	let since = await fixture.state();
	await fixture.one("Email/set", { update: { "m-inbox": { "keywords/$seen": true } } });
	const counts = await fixture.one("Mailbox/changes", { sinceState: since });
	assert.deepEqual(counts.updatedProperties, ["totalEmails", "unreadEmails", "totalThreads", "unreadThreads"]);
	assert.ok(counts.updated.includes(INBOX));

	since = await fixture.state();
	const created = await fixture.one("Mailbox/set", { create: { f: { name: "New", parentId: ACCOUNT } } });
	const folderId = created.created.f.id;
	const createdChanges = await fixture.one("Mailbox/changes", { sinceState: since });
	assert.ok(createdChanges.created.includes(folderId));
	assert.equal(createdChanges.updatedProperties, null);

	since = await fixture.state();
	await fixture.one("Mailbox/set", { update: { [folderId]: { name: "Renamed" } } });
	const renamed = await fixture.one("Mailbox/changes", { sinceState: since });
	assert.ok(renamed.updated.includes(folderId));
	assert.equal(renamed.updatedProperties, null);

	since = await fixture.state();
	await fixture.one("Mailbox/set", { destroy: [folderId] });
	const destroyed = await fixture.one("Mailbox/changes", { sinceState: since });
	assert.ok(destroyed.destroyed.includes(folderId));
	assert.equal(destroyed.updatedProperties, null);
});

test("sharee permissions and mailbox-scoped keys limit Mailbox/set and rights", async (t) => {
	const reader = await setup(t, { permission: "read_only" });
	const readerFolders = (await reader.one("Mailbox/get", {})).list;
	const readerInbox = readerFolders.find((item) => item.id === INBOX);
	assert.equal(readerInbox.myRights.maySetSeen, false);
	assert.equal(readerInbox.myRights.maySetKeywords, false);
	assert.equal(readerInbox.myRights.mayCreateChild, false);
	assert.equal((await reader.one("Mailbox/set", { create: { f: { name: "Mine", parentId: ACCOUNT } } })).notCreated.f.type, "forbidden");
	assert.equal((await reader.one("Mailbox/set", { update: { [`${TEAM}~f~f-work`]: { name: "X" } } })).notUpdated[`${TEAM}~f~f-work`].type, "forbidden");
	assert.equal((await reader.one("Mailbox/set", { destroy: [`${TEAM}~f~f-tax`] })).notDestroyed[`${TEAM}~f~f-tax`].type, "forbidden");

	const delegate = await setup(t, { permission: "send_on_behalf" });
	const delegateInbox = (await delegate.one("Mailbox/get", {})).list.find((item) => item.id === INBOX);
	assert.equal(delegateInbox.myRights.maySetSeen, true);
	assert.equal(delegateInbox.myRights.maySetKeywords, true);
	assert.equal(delegateInbox.myRights.mayCreateChild, false);
	assert.equal(delegateInbox.myRights.mayRemoveItems, false);
	assert.equal((await delegate.one("Mailbox/set", { create: { f: { name: "Mine", parentId: ACCOUNT } } })).notCreated.f.type, "forbidden");

	const scoped = await setup(t, { mailboxIds: ["mb-delegate"] });
	const scopedMailboxes = (await scoped.one("Mailbox/get", {})).list;
	assert.ok(scopedMailboxes.length > 0);
	assert.equal(scopedMailboxes.every((item) => item.id.startsWith("mb-delegate")), true);
	const cross = await scoped.one("Mailbox/set", { create: { f: { name: "Team", parentId: ACCOUNT } } });
	assert.equal(cross.notCreated.f.type, "invalidProperties");
});
