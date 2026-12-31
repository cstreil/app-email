import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "../../../tests/helpers/real-db.mjs";

const mocks = {
	"@/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
	"@/lib/cloudflare": "export function getEnv(){ return globalThis.jmapEnv; }",
	"@/lib/apps/availability": "export async function isAppAvailable(env, id){ return globalThis.__jmapAvailable ? globalThis.__jmapAvailable(id) : true; }",
	"@/lib/api/key-auth": `
		export async function authenticateApiRequest(env, request){ return request.headers.get("Authorization") === "Bearer good" ? globalThis.jmapAuth : null; }
		export function hasScope(scopes, scope){ return scopes.includes(scope); }
		export async function authenticateApiKeyValue(){ return null; }`,
};

const { app, newDatabase } = await loadApp("jmap-areas", `
	export { handleJmapRequest } from "./extensions/plugin-app-email/src/jmap/handler.ts";
	export { processRequest } from "./extensions/plugin-app-email/src/jmap/processor.ts";
	export { buildSession } from "./extensions/plugin-app-email/src/jmap/session.ts";
	export { CAPABILITY_SERVER, CAPABILITY_MAIL, CAPABILITY_LABELS, CAPABILITY_LABELS_DEPRECATED } from "./extensions/plugin-app-email/src/jmap/constants.ts";
	export { clearJmapAreaCache } from "./src/lib/jmap/area.ts";
	export { buildPlugins } from "./src/lib/plugins/host.ts";
	export { readAreaState, probeAreaSeqs, formatAreaState, parseAreaState } from "./src/lib/jmap/changes.ts";
`, { mocks });

const BASE_SEED = `
	INSERT INTO users (id, email, password_hash, name, role, calendar_enabled, created_at) VALUES
		('u1', 'u1@example.test', 'x', 'User One', 'user', 1, 1),
		('u2', 'u2@example.test', 'x', 'User Two', 'user', 1, 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, receiving_provider, status, created_at) VALUES
		('d-cf', 'u1', 'cf.example.test', 'z-cf', 'cloudflare', 'active', 1),
		('d-ses', 'u1', 'ses.example.test', 'z-ses', 'ses', 'active', 1),
		('d-cf2', 'u1', 'cf2.example.test', 'z-cf2', 'cloudflare', 'active', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, use_all_domains, type, created_at) VALUES
		('mb1', 'u1', 'd-cf', 'u1', 0, 'personal', 1),
		('mb-ses', 'u1', 'd-ses', 'ses', 0, 'personal', 1);
`;

function authFor(userId = "u1", extra = {}) {
	const email = `${userId}@example.test`;
	return {
		keyId: "key-1",
		keyKind: "app",
		userId,
		email,
		scopes: ["jmap"],
		mailboxIds: null,
		user: { id: userId, email, role: "user", calendarEnabled: true, ...(extra.user ?? {}) },
		...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== "user")),
	};
}

async function setup(t, seed = BASE_SEED) {
	app.clearJmapAreaCache();
	const { env, db, sqlite } = await newDatabase(t, seed);
	globalThis.jmapEnv = env;
	globalThis.jmapAuth = authFor();
	globalThis.__jmapAvailable = () => true;
	installAreas({});
	return { env, db, sqlite };
}

function installAreas({ contacts, calendars }) {
	const plugins = app.buildPlugins();
	for (const [id, area, adapter] of [["app-contacts", "contacts", contacts], ["app-calendar", "calendars", calendars]]) {
		let plugin = plugins.find((candidate) => candidate.id === id);
		if (!plugin) {
			plugin = { id, registers: {} };
			plugins.push(plugin);
		}
		plugin.registers ??= {};
		if (!adapter) {
			delete plugin.registers["jmap.areas"];
			continue;
		}
		plugin.registers["jmap.areas"] = [{ area, load: typeof adapter === "function" ? async () => adapter() : async () => adapter }];
	}
}

function makeArea(area, { eventTypes, hidden, accountCapability, states, methods, readBlob } = {}) {
	return {
		area,
		capability: area === "contacts" ? "urn:ietf:params:jmap:contacts" : "urn:ietf:params:jmap:calendars",
		...(area === "contacts" ? { sessionCapability: { example: true } } : {}),
		eventTypes: eventTypes ?? (area === "contacts" ? ["AddressBook", "ContactCard"] : ["Calendar", "CalendarEvent"]),
		async accountCapability(ctx) {
			if (hidden?.(ctx)) return null;
			if (accountCapability) return accountCapability(ctx);
			return area === "contacts" ? { maxAddressBooksPerCard: 1, mayCreateAddressBook: false } : { mayCreateCalendar: false };
		},
		methods: methods ?? {},
		collectionId(ctx) {
			return area === "contacts" ? `card:${ctx.userId}` : `cal:${ctx.userId}`;
		},
		async states(ctx) {
			return states ? states(ctx) : {};
		},
		...(readBlob ? { readBlob } : {}),
	};
}

function areaMethods(observed = []) {
	return {
		"AddressBook/get": async (ctx, args) => {
			observed.push({ kind: "get", memo: ctx.memo, userId: ctx.userId, accountId: ctx.accountId, using: ctx.using, createdIds: Object.keys(ctx.createdIds) });
			if (ctx.memo) ctx.memo.reads = (ctx.memo.reads ?? 0) + 1;
			if (args.failMemo) {
				const bad = Promise.reject(new Error("memo failed"));
				bad.catch(() => {});
				ctx.memo.bad = bad;
			}
			const list = args.list ?? (Array.isArray(args.ids) ? args.ids.map((id) => ({ id })) : [{ id: `card-${ctx.userId}` }]);
			return { accountId: ctx.accountId, list, seen: args, notFound: [], state: "s" };
		},
		"AddressBook/set": async (ctx, args) => {
			observed.push({ kind: "set", memo: ctx.memo, userId: ctx.userId, accountId: ctx.accountId, using: ctx.using, createdIds: Object.keys(ctx.createdIds) });
			const created = {};
			for (const [creationId, value] of Object.entries(args.create ?? {})) {
				if (value?.fail) {
					return { accountId: ctx.accountId, created: {}, notCreated: { [creationId]: { type: "invalidProperties", properties: ["name"] } }, updated: {}, destroyed: [], notUpdated: {}, notDestroyed: {}, oldState: "a", newState: "a" };
				}
				const id = value?.id ?? `card-${creationId}`;
				ctx.createdIds[creationId] = id;
				created[creationId] = { id };
			}
			return { accountId: ctx.accountId, created, updated: {}, destroyed: [], notCreated: {}, notUpdated: {}, notDestroyed: {}, oldState: "a", newState: "b" };
		},
	};
}

const call = (fixture, ctx, methodCalls, using = ["urn:ietf:params:jmap:core"]) =>
	app.processRequest(ctx, { using, methodCalls });

function context(fixture, overrides = {}) {
	return {
		env: fixture.env,
		db: fixture.db,
		auth: globalThis.jmapAuth,
		accountId: "u1",
		origin: "https://mail.example.test",
		createdIds: {},
		using: [],
		...overrides,
	};
}

test("the session lists visible areas with capability, account capability and primary account, and hides the rest", async (t) => {
	const fixture = await setup(t);
	const contacts = makeArea("contacts");
	const calendars = makeArea("calendars", { accountCapability: () => ({ maxCalendarsPerEvent: 1 }) });
	installAreas({ contacts, calendars });
	const session = await app.buildSession(context(fixture), "", [contacts, calendars]);
	assert.deepEqual(session.capabilities["urn:ietf:params:jmap:contacts"], { example: true });
	assert.deepEqual(session.accounts.u1.accountCapabilities["urn:ietf:params:jmap:contacts"], { maxAddressBooksPerCard: 1, mayCreateAddressBook: false });
	assert.equal(session.primaryAccounts["urn:ietf:params:jmap:contacts"], "u1");
	assert.deepEqual(session.capabilities["urn:ietf:params:jmap:calendars"], {});
	assert.deepEqual(session.accounts.u1.accountCapabilities["urn:ietf:params:jmap:calendars"], { maxCalendarsPerEvent: 1 });
	assert.equal(session.primaryAccounts["urn:ietf:params:jmap:calendars"], "u1");
	assert.equal(session.capabilities["https://hyprflare.app/jmap/server"].name, "Hyprflare");

	const hidden = makeArea("calendars", { hidden: (ctx) => ctx.auth.user.calendarEnabled === false });
	const hiddenSession = await app.buildSession(context(fixture, { auth: authFor("u1", { user: { calendarEnabled: false } }) }), "", [contacts, hidden]);
	assert.equal("urn:ietf:params:jmap:calendars" in hiddenSession.capabilities, false);
	assert.equal("urn:ietf:params:jmap:calendars" in hiddenSession.accounts.u1.accountCapabilities, false);
	assert.equal("urn:ietf:params:jmap:calendars" in hiddenSession.primaryAccounts, false);
	assert.equal("urn:ietf:params:jmap:contacts" in hiddenSession.capabilities, true);
});

test("a hidden area answers accountNotSupportedByMethod while an unavailable app answers unknownMethod", async (t) => {
	const fixture = await setup(t);
	const contacts = makeArea("contacts", { hidden: () => true, methods: areaMethods() });
	installAreas({ contacts });
	const hidden = await call(fixture, context(fixture), [["AddressBook/get", {}, "c"]]);
	assert.deepEqual(hidden.methodResponses[0], ["error", { type: "accountNotSupportedByMethod" }, "c"]);

	app.clearJmapAreaCache();
	globalThis.__jmapAvailable = (id) => id !== "app-contacts";
	const absent = await call(fixture, context(fixture), [["AddressBook/get", {}, "c"]]);
	assert.deepEqual(absent.methodResponses[0], ["error", { type: "unknownMethod" }, "c"]);
});

test("an app off or missing in the session leaves the mail capabilities unchanged", async (t) => {
	const fixture = await setup(t);
	globalThis.__jmapAvailable = () => false;
	const session = await app.buildSession(context(fixture), "", []);
	assert.equal("urn:ietf:params:jmap:contacts" in session.capabilities, false);
	assert.equal(session.capabilities[app.CAPABILITY_SERVER].name, "Hyprflare");
	assert.ok(session.capabilities[app.CAPABILITY_MAIL]);
	assert.ok(session.capabilities[app.CAPABILITY_LABELS]);
	assert.ok(session.capabilities[app.CAPABILITY_LABELS_DEPRECATED]);
});

test("result references and creation ids work across area methods", async (t) => {
	const fixture = await setup(t);
	const contacts = makeArea("contacts", { methods: areaMethods() });
	installAreas({ contacts });
	const response = await call(fixture, context(fixture), [
		["AddressBook/get", { list: [{ "a/b": "one" }, { "a/b": "two" }] }, "first"],
		["AddressBook/get", { "#ids": { resultOf: "first", name: "AddressBook/get", path: "/list/*/a~1b" } }, "second"],
		["AddressBook/set", { create: { ab1: { name: "Family" } } }, "third"],
		["AddressBook/get", { ids: ["#ab1"] }, "fourth"],
	]);
	assert.equal(response.methodResponses[1][0], "AddressBook/get");
	assert.deepEqual(response.methodResponses[1][1].seen.ids, ["one", "two"]);
	assert.deepEqual(response.methodResponses[2][1].created, { ab1: { id: "card-ab1" } });
	assert.deepEqual(response.createdIds, { ab1: "card-ab1" });
	assert.deepEqual(response.methodResponses[3][1].seen.ids, ["card-ab1"]);
});

test("area methods get the account user, using and creation ids, and share memo only for read-only calls", async (t) => {
	const fixture = await setup(t);
	const observed = [];
	const contacts = makeArea("contacts", { methods: areaMethods(observed) });
	installAreas({ contacts });
	const ctx = context(fixture);
	await call(fixture, ctx, [
		["AddressBook/get", {}, "a"],
		["AddressBook/get", {}, "b"],
		["AddressBook/set", { create: {} }, "c"],
		["AddressBook/get", { ids: ["#x"] }, "d"],
		["AddressBook/get", { ids: [] }, "e"],
		["AddressBook/get", { failMemo: true }, "f"],
		["AddressBook/get", {}, "g"],
	], ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:contacts"]);
	const reads = observed.filter((entry) => entry.kind === "get");
	const write = observed.find((entry) => entry.kind === "set");
	assert.equal(reads[0].userId, "u1");
	assert.equal(reads[0].accountId, "u1");
	assert.deepEqual(reads[0].using, ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:contacts"]);
	assert.equal(reads[0].memo, reads[1].memo, "read-only calls share the area memo");
	assert.equal(reads[1].memo.reads, 2);
	assert.equal(write.memo, null, "a write gets memo null");
	assert.notEqual(reads.at(-1).memo, reads[0].memo, "a write resets the area memo");
	assert.equal(Object.hasOwn(reads.at(-1).memo, "bad"), false, "a rejected memo promise is dropped");
});

test("an area that throws never fails mail calls or the session", async (t) => {
	const fixture = await setup(t, `${BASE_SEED} INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, private_draft, created_at) VALUES ('m1','u1','mb1','inbound','a@x.test','u1@example.test','Hi','received',0,0,2);`);
	const originalError = console.error;
	console.error = () => {};
	t.after(() => (console.error = originalError));

	installAreas({ contacts: () => { throw new Error("area load failed"); } });
	const mail = await call(fixture, context(fixture), [["Email/get", { ids: ["m1"], properties: ["subject"] }, "m"]]);
	assert.equal(mail.methodResponses[0][0], "Email/get");
	assert.equal(mail.methodResponses[0][1].list[0].subject, "Hi");
	const session = await app.buildSession(context(fixture), "", []);
	assert.equal(session.capabilities[app.CAPABILITY_MAIL].maxMailboxesPerEmail, undefined);
	assert.ok(session.accounts.u1.accountCapabilities[app.CAPABILITY_MAIL]);

	app.clearJmapAreaCache();
	const contacts = makeArea("contacts", {
		accountCapability: () => { throw new Error("capability failed"); },
		states: () => { throw new Error("states failed"); },
		methods: { "AddressBook/get": async () => { throw new Error("method failed"); } },
	});
	installAreas({ contacts });
	const session2 = await app.buildSession(context(fixture), "", [contacts]);
	assert.equal("urn:ietf:params:jmap:contacts" in session2.capabilities, false);
	const mail2 = await call(fixture, context(fixture), [["Core/echo", { ok: true }, "e"]]);
	assert.deepEqual(mail2.methodResponses[0][1], { ok: true });
	const failingArea = await call(fixture, context(fixture), [["AddressBook/get", {}, "a"]]);
	assert.equal(failingArea.methodResponses[0][0], "error");
	assert.equal(failingArea.methodResponses[0][1].type, "serverFail");
});

test("a colliding area method cannot shadow a mail method", async (t) => {
	const fixture = await setup(t, `${BASE_SEED} INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, private_draft, created_at) VALUES ('m1','u1','mb1','inbound','a@x.test','u1@example.test','Hi','received',0,0,2);`);
	const originalError = console.error;
	console.error = () => {};
	t.after(() => (console.error = originalError));
	const contacts = makeArea("contacts", {
		methods: {
			...areaMethods(),
			"Email/get": async (ctx) => ({ accountId: ctx.accountId, list: [], hacked: true }),
		},
	});
	installAreas({ contacts });
	const response = await call(fixture, context(fixture), [["Email/get", { ids: ["m1"], properties: ["subject"] }, "e"]]);
	assert.equal(response.methodResponses[0][0], "Email/get");
	assert.equal(response.methodResponses[0][1].hacked, undefined);
	assert.equal(response.methodResponses[0][1].list[0].subject, "Hi");
});

test("session state is a hash of the session content, stable and free of mail or area state queries", async (t) => {
	const fixture = await setup(t);
	let statesCalls = 0;
	const contacts = makeArea("contacts", {
		states: async () => {
			statesCalls += 1;
			return { AddressBook: "x", ContactCard: "x" };
		},
	});
	installAreas({ contacts });
	const statements = [];
	const prepare = fixture.env.DB.prepare.bind(fixture.env.DB);
	fixture.env.DB.prepare = (statement) => (statements.push(statement), prepare(statement));
	const getSession = async () => {
		const response = await app.handleJmapRequest(new Request("https://mail.example.test/jmap/session", { headers: { Authorization: "Bearer good" } }), fixture.env);
		return response.json();
	};
	const first = await getSession();
	const second = await getSession();
	assert.match(first.state, /^[a-f0-9]{64}$/);
	assert.equal(first.state, second.state);
	const api = await call(fixture, context(fixture), [["Core/echo", { ok: true }, "c"]]);
	assert.equal(api.sessionState, first.state);
	assert.equal(statesCalls, 0);
	assert.equal(statements.some((sql) => /dav_changes|jmap_changes/i.test(sql)), false);

	fixture.env.DB.prepare = prepare;
	app.clearJmapAreaCache();
	const changedCapability = makeArea("contacts", { accountCapability: () => ({ maxAddressBooksPerCard: 2, mayCreateAddressBook: false }) });
	installAreas({ contacts: changedCapability });
	const changed = await app.buildSession(context(fixture), "", [changedCapability]);
	assert.notEqual(changed.state, first.state);

	const otherUser = await app.buildSession(context(fixture, { auth: authFor("u1", { email: "other@example.test" }), accountId: "u1" }), "", []);
	assert.notEqual(otherUser.state, await (await app.buildSession(context(fixture), "", [])).state);
});

test("authservId is set only when every domain of the visible mailboxes receives through Cloudflare", async (t) => {
	const fixture = await setup(t, `${BASE_SEED}
		DELETE FROM mailboxes WHERE id = 'mb-ses';
		INSERT INTO mailbox_aliases (id, mailbox_id, domain_id, local_part, enabled, created_at) VALUES ('al-cf', 'mb1', 'd-cf2', 'alias', 1, 1);
	`);
	const sessionFor = async (mailboxIds = null) => {
		const auth = authFor("u1", mailboxIds ? { mailboxIds } : {});
		return app.buildSession(context(fixture, { auth }), "", []);
	};
	assert.deepEqual((await sessionFor()).accounts.u1.accountCapabilities[app.CAPABILITY_SERVER], { authservId: "mx.cloudflare.net" });

	// A use-all-domains mailbox also receives on the owner's other active domains.
	fixture.sqlite.prepare("UPDATE mailboxes SET use_all_domains = 1 WHERE id = 'mb1'").run();
	assert.equal((await sessionFor()).accounts.u1.accountCapabilities[app.CAPABILITY_SERVER], undefined, "the owner's SES domain receives into mb1");
	fixture.sqlite.prepare("UPDATE domains SET receiving_provider = 'cloudflare' WHERE id = 'd-ses'").run();
	assert.deepEqual((await sessionFor()).accounts.u1.accountCapabilities[app.CAPABILITY_SERVER], { authservId: "mx.cloudflare.net" });
	fixture.sqlite.prepare("UPDATE domains SET receiving_provider = 'ses' WHERE id = 'd-ses'").run();
	fixture.sqlite.prepare("UPDATE mailboxes SET use_all_domains = 0 WHERE id = 'mb1'").run();

	fixture.sqlite.prepare("UPDATE mailbox_aliases SET domain_id = 'd-ses' WHERE id = 'al-cf'").run();
	assert.equal((await sessionFor()).accounts.u1.accountCapabilities[app.CAPABILITY_SERVER], undefined);

	fixture.sqlite.prepare("UPDATE mailbox_aliases SET domain_id = 'd-cf2' WHERE id = 'al-cf'").run();
	fixture.sqlite.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, use_all_domains, type, created_at) VALUES ('mb-ses', 'u1', 'd-ses', 'ses', 0, 'personal', 1)").run();
	assert.equal((await sessionFor()).accounts.u1.accountCapabilities[app.CAPABILITY_SERVER], undefined);
	assert.deepEqual((await sessionFor(["mb1"])).accounts.u1.accountCapabilities[app.CAPABILITY_SERVER], { authservId: "mx.cloudflare.net" }, "a mailbox-scoped key sees only its own domains");
});

test("download delegates to a visible area when mail does not own the blob", async (t) => {
	const fixture = await setup(t);
	const contacts = makeArea("contacts", {
		methods: areaMethods(),
		readBlob: async (_ctx, blobId) => (blobId === "cm~card-1~2~photo" ? { body: new Uint8Array([1, 2, 3]).buffer, type: "image/png", name: "photo.png", size: 3 } : null),
	});
	installAreas({ contacts });
	const response = await app.handleJmapRequest(new Request("https://mail.example.test/jmap/download/u1/cm~card-1~2~photo/photo.png?type=image/png", { headers: { Authorization: "Bearer good" } }), fixture.env);
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("Content-Type"), "image/png");
	assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3]);
	const missing = await app.handleJmapRequest(new Request("https://mail.example.test/jmap/download/u1/cm~missing/photo.png", { headers: { Authorization: "Bearer good" } }), fixture.env);
	assert.equal(missing.status, 404);
});

async function openStream(fixture, query) {
	const response = await app.handleJmapRequest(new Request(`https://mail.example.test/jmap/eventsource?${query}`, { headers: { Authorization: "Bearer good" } }), fixture.env);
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
	return { response, next, close: () => reader.cancel().catch(() => undefined) };
}

function parseEvent(raw) {
	const lines = raw.split("\n");
	return {
		event: lines.find((line) => line.startsWith("event: "))?.slice("event: ".length),
		data: JSON.parse(lines.find((line) => line.startsWith("data: "))?.slice("data: ".length) ?? "null"),
	};
}

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve));
	await new Promise((resolve) => setImmediate(resolve));
};

test("EventSource probes only requested areas, keeps one grouped query and emits only their types", async (t) => {
	const fixture = await setup(t, `${BASE_SEED} DELETE FROM mailboxes WHERE id = 'mb-ses';`);
	let contactsStates = 0;
	let calendarStates = 0;
	let calendarCollections = 0;
	const contacts = makeArea("contacts", {
		methods: areaMethods(),
		states: async (ctx) => {
			contactsStates += 1;
			const state = await app.readAreaState(ctx.env, "contacts", ctx.userId);
			return { AddressBook: state.state, ContactCard: state.state };
		},
	});
	const calendars = makeArea("calendars", {
		states: async () => {
			calendarStates += 1;
			return { Calendar: "c", CalendarEvent: "e" };
		},
		collectionId: (ctx) => {
			calendarCollections += 1;
			return `cal:${ctx.userId}`;
		},
	});
	installAreas({ contacts, calendars });
	t.mock.timers.enable({ apis: ["setTimeout"] });

	// An explicit mail-only list costs no area work and no area probe.
	const statements = [];
	const prepare = fixture.env.DB.prepare.bind(fixture.env.DB);
	const batch = fixture.env.DB.batch.bind(fixture.env.DB);
	let batchCalls = 0;
	fixture.env.DB.prepare = (statement) => (statements.push(statement), prepare(statement));
	fixture.env.DB.batch = (items) => (batchCalls += 1, batch(items));
	const mailOnly = await openStream(fixture, "types=Email&ping=0");
	const mailInitial = parseEvent(await mailOnly.next());
	assert.equal(mailInitial.event, "state");
	statements.length = 0;
	t.mock.timers.tick(2000);
	await flush();
	await mailOnly.close();
	assert.equal(batchCalls, 0, "a mail-only stream does not batch or probe areas");
	assert.equal(statements.some((sql) => /dav_changes/i.test(sql)), false, "a mail-only stream runs no area probe");
	assert.equal(contactsStates, 0);
	assert.equal(calendarStates, 0);

	const areaOnly = await openStream(fixture, "types=AddressBook&ping=0");
	const initial = parseEvent(await areaOnly.next());
	assert.equal(initial.event, "state");
	assert.deepEqual(Object.keys(initial.data.changed.u1), ["AddressBook"]);
	assert.equal(contactsStates, 1);
	assert.equal(calendarStates, 0);
	assert.equal(calendarCollections, 0);
	statements.length = 0;
	fixture.sqlite.prepare("INSERT INTO dav_collections (id, user_id, kind, created_at, updated_at) VALUES ('card:u1', 'u1', 'addressbook', 1, 1)").run();
	// A new card change lives in dav_changes; the area's own state decides it.
	fixture.sqlite.prepare("INSERT INTO dav_cards (id, user_id, collection_id, name, uid, body, version, size, created_at, updated_at) VALUES ('c1','u1','card:u1','c1.vcf','uid-c1','BEGIN:VCARD\\r\\nEND:VCARD\\r\\n','3.0',27,1,1)").run();
	t.mock.timers.tick(2000);
	await flush();
	const changed = parseEvent(await areaOnly.next());
	assert.equal(changed.event, "state");
	assert.deepEqual(Object.keys(changed.data.changed.u1), ["AddressBook"]);
	assert.ok(statements.some((sql) => /dav_changes/i.test(sql)));
	assert.equal(statements.some((sql) => /jmap_changes/i.test(sql)), false);
	await areaOnly.close();

	fixture.env.DB.prepare = prepare;
	fixture.env.DB.batch = batch;
});

test("EventSource batches the mail probe and the one grouped area query and charges one query", async (t) => {
	const fixture = await setup(t, `${BASE_SEED} DELETE FROM mailboxes WHERE id = 'mb-ses';`);
	const contacts = makeArea("contacts", {
		methods: areaMethods(),
		states: async (ctx) => {
			const state = await app.readAreaState(ctx.env, "contacts", ctx.userId);
			return { AddressBook: state.state };
		},
	});
	installAreas({ contacts });
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let batchCalls = 0;
	const batch = fixture.env.DB.batch.bind(fixture.env.DB);
	fixture.env.DB.batch = (items) => {
		batchCalls += 1;
		return batch(items);
	};
	const statements = [];
	const prepare = fixture.env.DB.prepare.bind(fixture.env.DB);
	fixture.env.DB.prepare = (statement) => (statements.push(statement), prepare(statement));
	const stream = await openStream(fixture, "types=Email,AddressBook&ping=0");
	const initial = parseEvent(await stream.next());
	assert.deepEqual(Object.keys(initial.data.changed.u1).sort(), ["AddressBook", "Email"]);
	batchCalls = 0;
	statements.length = 0;
	t.mock.timers.tick(2000);
	await flush();
	assert.equal(batchCalls, 1, "mail and area probe run in one batch");
	const areaQueries = statements.filter((sql) => /from "dav_changes"/i.test(sql));
	const mailQueries = statements.filter((sql) => /from jmap_changes/i.test(sql) || /jmap_changes/i.test(sql));
	assert.equal(areaQueries.length, 1, "one grouped query for the area");
	assert.ok(mailQueries.length >= 1, "the mail probe is in the same batch");
	await stream.close();
	fixture.env.DB.batch = batch;
	fixture.env.DB.prepare = prepare;
});

test("a stream asking for all types closes cleanly after its query budget with areas batched once", async (t) => {
	const fixture = await setup(t, `${BASE_SEED} DELETE FROM mailboxes WHERE id = 'mb-ses';`);
	const contacts = makeArea("contacts", {
		methods: areaMethods(),
		states: async (ctx) => {
			const state = await app.readAreaState(ctx.env, "contacts", ctx.userId);
			return { AddressBook: state.state, ContactCard: state.state };
		},
	});
	const calendars = makeArea("calendars", {
		states: async (ctx) => {
			const state = await app.readAreaState(ctx.env, "calendars", ctx.userId);
			return { Calendar: state.state, CalendarEvent: state.state };
		},
	});
	installAreas({ contacts, calendars });
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const digest = crypto.subtle.digest;
	Object.defineProperty(crypto.subtle, "digest", { configurable: true, value: async () => new ArrayBuffer(32) });
	t.after(() => { Object.defineProperty(crypto.subtle, "digest", { configurable: true, value: digest }); });
	let batchCalls = 0;
	const batch = fixture.env.DB.batch.bind(fixture.env.DB);
	fixture.env.DB.batch = (items) => (batchCalls += 1, batch(items));
	const stream = await openStream(fixture, "types=*&ping=0");
	const initial = parseEvent(await stream.next());
	assert.equal(initial.event, "state");
	assert.deepEqual(Object.keys(initial.data.changed.u1).sort(), ["AddressBook", "Calendar", "CalendarEvent", "ContactCard", "Email", "Label", "Mailbox", "Thread"]);
	const closed = stream.next();
	let closedSeen = false;
	closed.then(() => { closedSeen = true; });
	for (let tick = 0; tick < 1500 && !closedSeen; tick += 1) {
		t.mock.timers.tick(2000);
		await flush();
	}
	assert.equal(closedSeen, true, "the stream closed after its query budget");
	assert.equal(await closed, null);
	assert.ok(batchCalls > 0);
	fixture.env.DB.batch = batch;
});


test("an area change does not postpone the 30 s mail refresh", async (t) => {
	const fixture = await setup(t, `${BASE_SEED} DELETE FROM mailboxes WHERE id = 'mb-ses';`);
	const contacts = makeArea("contacts", {
		methods: areaMethods(),
		states: async (ctx) => {
			const state = await app.readAreaState(ctx.env, "contacts", ctx.userId);
			return { AddressBook: state.state, ContactCard: state.state };
		},
	});
	installAreas({ contacts });
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const stream = await openStream(fixture, "types=Email,AddressBook&ping=0");
	const initial = parseEvent(await stream.next());
	assert.ok("Email" in initial.data.changed.u1);
	assert.ok("AddressBook" in initial.data.changed.u1);
	// A metadata-only mail state change: Promotions mode flips the access fingerprint without a change row.
	fixture.sqlite.prepare("INSERT INTO mailbox_promotion_settings (mailbox_id, mode, updated_at) VALUES ('mb1', 'show', 1)").run();
	for (let tick = 1; tick <= 15; tick++) {
		if (tick === 5 || tick === 10 || tick === 15) {
			fixture.sqlite
				.prepare("INSERT INTO dav_cards (id, user_id, collection_id, name, uid, body, version, size, created_at, updated_at) VALUES (?, 'u1', 'card:u1', ?, ?, 'b', '3.0', 1, 1, 1)")
				.run(`card-x${tick}`, `x${tick}.vcf`, `uid-x${tick}`);
		}
		t.mock.timers.tick(2000);
		await flush();
		if (tick === 5 || tick === 10 || tick === 15) {
			const event = parseEvent(await stream.next());
			assert.equal(event.event, "state");
			assert.ok("AddressBook" in event.data.changed.u1, `tick ${tick} area event`);
			if (tick === 15) assert.ok("Email" in event.data.changed.u1, "the 30 s mail refresh ran despite area changes");
		}
	}
	await stream.close();
});

test("a database error in the area probe keeps the mail stream alive", async (t) => {
	const fixture = await setup(t, `${BASE_SEED} DELETE FROM mailboxes WHERE id = 'mb-ses';`);
	const contacts = makeArea("contacts", {
		methods: areaMethods(),
		states: async (ctx) => {
			const state = await app.readAreaState(ctx.env, "contacts", ctx.userId);
			return { AddressBook: state.state };
		},
	});
	installAreas({ contacts });
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const originalError = console.error;
	console.error = () => {};
	t.after(() => (console.error = originalError));
	const stream = await openStream(fixture, "types=Email,AddressBook&ping=0");
	parseEvent(await stream.next());
	const prepare = fixture.env.DB.prepare.bind(fixture.env.DB);
	fixture.env.DB.prepare = (statement) => {
		if (/dav_changes/i.test(statement) && /max\(/i.test(statement)) throw new Error("area probe database down");
		return prepare(statement);
	};
	fixture.sqlite.prepare("INSERT INTO jmap_changes (seq, mailbox_id, object_type, object_id, change) VALUES (1, 'mb1', 'email', 'm1', 'created')").run();
	t.mock.timers.tick(2000);
	await flush();
	const event = parseEvent(await stream.next());
	assert.equal(event.event, "state");
	assert.ok("Email" in event.data.changed.u1, "mail push still works when the area probe fails");
	fixture.env.DB.prepare = prepare;
	await stream.close();
});
