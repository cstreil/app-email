import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "../../../tests/helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("jmap-rfc-fixes", `
	export { processRequest } from "./extensions/plugin-app-email/src/jmap/processor.ts";
	export { handleJmapRequest } from "./extensions/plugin-app-email/src/jmap/handler.ts";
	export { storeUpload, readBlob, readUpload } from "./extensions/plugin-app-email/src/jmap/blobs.ts";
	export { buildSession } from "./extensions/plugin-app-email/src/jmap/session.ts";
	export { FileBucket } from "./server/runtime/file-bucket.ts";
	export { resetStateCache } from "./extensions/plugin-app-email/src/jmap/state-cache.ts";
	export { CAPABILITY_LABELS, CAPABILITY_MAIL, CAPABILITY_SUBMISSION, LIMITS } from "./extensions/plugin-app-email/src/jmap/constants.ts";
`, {
	mocks: {
		"@/lib/apps/gate": "export const appGate = (_id, handler) => handler;",
		"@/lib/cloudflare": "export function getEnv(){ return globalThis.jmapEnv; }",
		"@/lib/api/key-auth": `
			export async function authenticateApiRequest(env, request){ const auth = request.headers.get("Authorization"); return auth === "Bearer good" ? globalThis.jmapAuth : null; }
			export function hasScope(scopes, scope){ return scopes.includes(scope); }
			export async function authenticateApiKeyValue(){ return null; }`,
		"@mailflare/plugin-sdk/host/lib/email/send": `export async function sendEmail(env, input){ return globalThis.__jmapSend(env, input); }`,
	},
});

const triggers = readFileSync(new URL("../migrations/sqlite/0003_jmap_message_labels.sql", import.meta.url), "utf8").split("--> statement-breakpoint");
const TEAM = "mb-team";
const INBOX = `${TEAM}~inbox`;
const DRAFTS = `${TEAM}~drafts`;
const SENT = `${TEAM}~sent`;
const SPAM = `${TEAM}~junk`;
const TRASH = `${TEAM}~trash`;
const ARCHIVE = `${TEAM}~archive`;
const OWN = "mb-delegate";
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission", "https://streil.me/jmap/labels"];

async function setup(t, seed = "") {
	const { env, db, sqlite } = await newDatabase(t, sharedMailboxSeed("full_access") + seed);
	for (const statement of triggers) if (statement.trim()) sqlite.exec(statement);
	const bucketDir = mkdtempSync(join(tmpdir(), "mailflare-jmap-fixes-"));
	env.BUCKET = new app.FileBucket(bucketDir);
	t.after(() => rmSync(bucketDir, { recursive: true, force: true }));
	const context = (userId = "delegate") => {
		const user = { id: userId, email: `${userId}@example.com`, role: "user", name: userId };
		return {
			env, db, accountId: userId, origin: "http://localhost", createdIds: {}, memo: undefined,
			auth: { keyId: "key", keyKind: "app", userId, email: `${userId}@example.com`, user, scopes: ["jmap"], mailboxIds: null },
		};
	};
	const call = async (methodCalls, ctx = context()) => app.processRequest(ctx, { using: USING, methodCalls });
	const one = async (name, args, ctx = context()) => {
		const response = await call([[name, args, "c"]], ctx);
		return response.methodResponses[0][1];
	};
	const email = async (id, properties, ctx = context()) => (await one("Email/get", { ids: [id], ...(properties ? { properties } : {}) }, ctx)).list[0];
	const state = async () => (await one("Email/get", { ids: [] })).state;
	return { env, db, sqlite, context, call, one, email, state, t };
}

/** A sendEmail stand-in that writes the same Sent row + outbound job the real pipeline does. */
function mockSend(fixture) {
	let counter = 0;
	fixture.sends = [];
	globalThis.__jmapSend = async (env, input) => {
		counter += 1;
		const sentId = `msg_sent_${counter}`;
		const jobId = `job_${counter}`;
		const now = Math.floor(Date.now() / 1000);
		const threadId = input.threadId ?? sentId;
		fixture.sqlite.prepare(
			"INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, cc_addr, bcc_addr, subject, snippet, text_body, html_body, status, read, private_draft, thread_id, provider_message_id, in_reply_to, references_header, created_at) VALUES (?, ?, ?, 'outbound', ?, ?, ?, ?, ?, ?, ?, ?, 'sent', 1, 0, ?, ?, ?, ?, ?)",
		).run(sentId, input.userId, input.mailboxId, input.from, input.to ?? "", input.cc ?? null, input.bcc ?? null, input.subject, "snippet", input.text ?? null, input.html ?? null, threadId, `<sent-${counter}@example.com>`, input.inReplyTo ?? null, input.references ?? null, now);
		fixture.sqlite.prepare(
			"INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, created_at, updated_at) VALUES (?, ?, ?, 'sent', ?, ?, ?)",
		).run(jobId, input.userId, sentId, JSON.stringify({ ...input, to: input.to, mailboxId: input.mailboxId, from: input.from }), now, now);
		fixture.sends.push({ input, sentId, jobId });
		return { messageId: sentId };
	};
	fixture.t.after(() => { delete globalThis.__jmapSend; });
}

async function createDraft(fixture, overrides = {}) {
	const response = await fixture.one("Email/set", { create: { d: {
		mailboxIds: { [DRAFTS]: true },
		from: [{ email: "team@example.com" }],
		to: [{ email: "carol@external.test" }],
		subject: "Draft subject",
		bodyValues: { t: { value: "Draft body" } },
		textBody: [{ partId: "t" }],
		...overrides,
	} } });
	assert.ok(response.created?.d?.id, JSON.stringify(response));
	return response.created.d;
}

// Point 1: import may use one upload several times; a draft claims and removes it.
test("Email/import reuses one upload; a draft takes the upload when it is created", async (t) => {
	const fixture = await setup(t);
	const ctx = fixture.context();
	const raw = new TextEncoder().encode("From: a@external.test\r\nTo: team@example.com\r\nSubject: Shared blob\r\nMessage-ID: <shared@external.test>\r\n\r\nBody").buffer;
	const upload = await app.storeUpload(ctx, raw, "message/rfc822", "shared.eml");
	const imported = await fixture.one("Email/import", { emails: {
		a: { blobId: upload.blobId, mailboxIds: { [INBOX]: true } },
		b: { blobId: upload.blobId, mailboxIds: { [ARCHIVE]: true } },
	} }, ctx);
	assert.ok(imported.created?.a?.id, JSON.stringify(imported));
	assert.ok(imported.created?.b?.id, JSON.stringify(imported));
	assert.deepEqual(imported.notCreated, {});
	assert.ok(await app.readBlob(ctx, upload.blobId), "import leaves the upload readable");

	const draft = await createDraft(fixture, { attachments: [{ blobId: upload.blobId }] });
	assert.ok(draft.id, "draft created from the same upload");
	assert.equal(await app.readBlob(ctx, upload.blobId), null, "the draft owns the upload and removes it");
	assert.equal(await app.readUpload(ctx, upload.blobId.split("~")[1]), null);
});

// Point 2: a missing blob in any form gives blobNotFound with the ids, nothing is created.
test("missing attachment blobs in flat or structured drafts give blobNotFound and create nothing", async (t) => {
	const fixture = await setup(t);
	const ctx = fixture.context();
	const valid = await app.storeUpload(ctx, new TextEncoder().encode("file").buffer, "text/plain", "ok.txt");
	const flat = await fixture.one("Email/set", { create: { d: {
		mailboxIds: { [DRAFTS]: true },
		from: [{ email: "team@example.com" }],
		subject: "Missing flat",
		bodyValues: { t: { value: "body" } },
		textBody: [{ partId: "t" }],
		attachments: [{ blobId: "up~upl_missing" }],
	} } }, ctx);
	assert.deepEqual(flat.notCreated.d, { type: "blobNotFound", notFound: ["up~upl_missing"] });
	assert.equal(fixture.sqlite.prepare("SELECT count(*) AS n FROM messages").get().n, 0);

	const mixed = await fixture.one("Email/set", { create: { d: {
		mailboxIds: { [DRAFTS]: true },
		from: [{ email: "team@example.com" }],
		subject: "Partial",
		bodyValues: { t: { value: "body" } },
		textBody: [{ partId: "t" }],
		attachments: [{ blobId: valid.blobId }, { blobId: "up~upl_other_missing" }],
	} } }, ctx);
	assert.deepEqual(mixed.notCreated.d, { type: "blobNotFound", notFound: ["up~upl_other_missing"] });
	assert.equal(fixture.sqlite.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
	assert.ok(await app.readBlob(ctx, valid.blobId), "a rejected draft does not consume the upload");

	const structured = await fixture.one("Email/set", { create: { d: {
		mailboxIds: { [DRAFTS]: true },
		from: [{ email: "team@example.com" }],
		bodyStructure: { type: "multipart/mixed", subParts: [
			{ type: "text/plain", partId: "t" },
			{ type: "text/plain", blobId: "up~upl_one", disposition: "attachment" },
			{ type: "text/plain", blobId: "up~upl_two", disposition: "attachment" },
		] },
		bodyValues: { t: { value: "body" } },
	} } }, ctx);
	assert.deepEqual(structured.notCreated.d, { type: "blobNotFound", notFound: ["up~upl_one", "up~upl_two"] });
	assert.equal(fixture.sqlite.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
});

// Point 3: immutable or unknown update properties are invalidProperties naming them.
test("Email/set rejects immutable and unknown update properties with invalidProperties", async (t) => {
	const fixture = await setup(t, "INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, created_at) VALUES ('m1', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Original', 'received', 0, 2);");
	const ctx = fixture.context();
	for (const [patch, property] of [
		[{ subject: "Changed" }, "subject"],
		[{ from: [{ email: "other@example.com" }] }, "from"],
		[{ bodyValues: {} }, "bodyValues"],
		[{ unknownThing: true }, "unknownThing"],
	]) {
		const result = await fixture.one("Email/set", { update: { m1: patch } }, ctx);
		assert.equal(result.notUpdated.m1.type, "invalidProperties", JSON.stringify(patch));
		assert.deepEqual(result.notUpdated.m1.properties, [property]);
	}
	assert.equal(fixture.sqlite.prepare("SELECT subject FROM messages WHERE id = 'm1'").get().subject, "Original");
	const mixed = await fixture.one("Email/set", { update: { m1: { subject: "Changed", "keywords/$flagged": true } } }, ctx);
	assert.equal(mixed.notUpdated.m1.type, "invalidProperties");
	assert.deepEqual(mixed.notUpdated.m1.properties, ["subject"]);
	assert.equal(fixture.sqlite.prepare("SELECT starred FROM messages WHERE id = 'm1'").get().starred, 0);
	const sameId = await fixture.one("Email/set", { update: { m1: { id: "m1", "keywords/$flagged": true } } }, ctx);
	assert.deepEqual(sameId.updated, { m1: null });
	assert.equal(fixture.sqlite.prepare("SELECT starred FROM messages WHERE id = 'm1'").get().starred, 1);
});

// Point 4: header values compare without case.
test("Email/query header filter compares values and references without case", async (t) => {
	const fixture = await setup(t, `
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, provider_message_id, references_header, created_at) VALUES
			('m_low', 'admin', 'mb-team', 'inbound', 'a@x.test', 'team@example.com', 'Low', 'received', '<welcome-1@external.test>', 'root-1@external.test', 2),
			('m_up', 'admin', 'mb-team', 'inbound', 'b@x.test', 'team@example.com', 'Up', 'received', '<WELCOME-2@EXTERNAL.TEST>', 'ROOT-2@EXTERNAL.TEST', 3);
	`);
	const ids = async (header) => (await fixture.one("Email/query", { filter: { header } })).ids.sort();
	assert.deepEqual(await ids(["Message-ID", "<WELCOME-1@EXTERNAL.TEST>"]), ["m_low"]);
	assert.deepEqual(await ids(["message-id", "welcome-2@external.test"]), ["m_up"]);
	assert.deepEqual(await ids(["Message-ID", "<welcome-2@external.test>"]), ["m_up"]);
	assert.deepEqual(await ids(["References", "<ROOT-1@EXTERNAL.TEST>"]), ["m_low"]);
	assert.deepEqual(await ids(["references", "root-2@external.test"]), ["m_up"]);
});

// Point 5: unknown filter fields are unsupportedFilter; bad operators are invalidArguments.
test("Email/query rejects unknown filters and operators instead of matching all", async (t) => {
	const fixture = await setup(t, "INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, created_at) VALUES ('m1', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Hello', 'received', 2);");
	for (const filter of [{ isUnread: true }, { bogus: "x" }, { operator: "AND", conditions: [{ isUnread: true }] }]) {
		const response = await fixture.call([["Email/query", { filter }, "q"]]);
		assert.equal(response.methodResponses[0][0], "error", JSON.stringify(filter));
		assert.equal(response.methodResponses[0][1].type, "unsupportedFilter", JSON.stringify(filter));
	}
	for (const filter of [
		{ operator: "XOR", conditions: [] },
		{ operator: "XOR", conditions: [{ from: "x" }] },
		{ operator: "AND", conditions: "nope" },
	]) {
		const response = await fixture.call([["Email/query", { filter }, "q"]]);
		assert.equal(response.methodResponses[0][0], "error", JSON.stringify(filter));
		assert.equal(response.methodResponses[0][1].type, "invalidArguments", JSON.stringify(filter));
	}
	const ok = await fixture.one("Email/query", { filter: { operator: "AND", conditions: [] } });
	assert.deepEqual(ok.ids, ["m1"]);
});

// Point 6: inMailboxOtherThan excludes only the listed Mailbox ids.
test("inMailboxOtherThan keeps drafts, folders and other mailboxes unless their place is listed", async (t) => {
	const fixture = await setup(t, `
		INSERT INTO folders (id, user_id, mailbox_id, name, color, parent_id, sort_order, created_at) VALUES ('f1', 'admin', 'mb-team', 'Work', '#2563eb', NULL, 0, 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, folder_id, private_draft, created_at) VALUES
			('m_inbox', 'admin', 'mb-team', 'inbound', 'a@x.test', 'team@example.com', 'Inbox', 'received', NULL, 0, 2),
			('m_draft', 'delegate', 'mb-team', 'outbound', 'team@example.com', 'x@example.net', 'Draft', 'draft', NULL, 0, 3),
			('m_folder', 'admin', 'mb-team', 'inbound', 'a@x.test', 'team@example.com', 'Folder', 'received', 'f1', 0, 4),
			('m_other', 'delegate', 'mb-delegate', 'inbound', 'a@x.test', 'delegate@example.com', 'Other', 'received', NULL, 0, 5);
	`);
	const ids = async (inMailboxOtherThan) => (await fixture.one("Email/query", { filter: { inMailboxOtherThan } })).ids.sort();
	assert.deepEqual(await ids([INBOX]), ["m_draft", "m_folder", "m_other"]);
	assert.deepEqual(await ids([`${TEAM}~f~f1`]), ["m_draft", "m_inbox", "m_other"]);
	assert.deepEqual(await ids([DRAFTS, INBOX]), ["m_folder", "m_other"]);
	assert.deepEqual(await ids([]), ["m_draft", "m_folder", "m_inbox", "m_other"]);
});

// Point 7: size filters and sort use Email/get's size (UTF-8 bodies + attachments) in SQL.
test("size filters and size sort match Email/get's byte size including attachments", async (t) => {
	const fixture = await setup(t, `
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, text_body, html_body, created_at) VALUES
			('m_big', 'admin', 'mb-team', 'inbound', 'a@x.test', 'team@example.com', 'Big', 'received', 'äöüß', '<p>hi</p>', 2),
			('m_small', 'admin', 'mb-team', 'inbound', 'a@x.test', 'team@example.com', 'Small', 'received', 'abc', NULL, 3),
			('m_offset', 'admin', 'mb-team', 'inbound', 'a@x.test', 'team@example.com', 'Utf', 'received', 'ä', NULL, 4);
		INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES
			('att1', 'm_big', 'f.bin', 'application/octet-stream', 20, 'attachment', 'r2/att1', 1);
	`);
	const sizes = {};
	for (const id of ["m_big", "m_small", "m_offset"]) sizes[id] = (await fixture.email(id, ["size"])).size;
	assert.deepEqual(sizes, { m_big: 8 + 9 + 20, m_small: 3, m_offset: 2 });
	assert.equal((await fixture.one("Email/get", { ids: ["m_big"], properties: ["adjuncts"] })).list[0].size, undefined, "unknown properties are not answered");
	const ids = async (args) => (await fixture.one("Email/query", { ...args, sort: args.sort ?? [{ property: "size", isAscending: true }] })).ids;
	assert.deepEqual(await ids({ filter: { minSize: 37 } }).then((list) => list.filter((id) => id === "m_big")), ["m_big"]);
	assert.deepEqual(await ids({ filter: { maxSize: 37 } }), ["m_offset", "m_small"]);
	assert.deepEqual(await ids({ filter: { minSize: 37, maxSize: 38 } }), ["m_big"]);
	assert.deepEqual(await ids({ filter: { minSize: 3, maxSize: 4 } }), ["m_small"]);
	assert.deepEqual(await ids({ sort: [{ property: "size", isAscending: true }] }), ["m_offset", "m_small", "m_big"]);
	assert.deepEqual(await ids({ sort: [{ property: "size", isAscending: false }] }), ["m_big", "m_small", "m_offset"]);
});

// Point 8: maxBodyValueBytes truncates in UTF-8 octets, never inside a character.
test("maxBodyValueBytes truncates by bytes without splitting a character", async (t) => {
	const fixture = await setup(t, "INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, text_body, created_at) VALUES ('m_utf', 'admin', 'mb-team', 'inbound', 'a@x.test', 'team@example.com', 'Utf', 'received', 'äöüß', 2);");
	const value = async (limit) => (await fixture.one("Email/get", { ids: ["m_utf"], fetchTextBodyValues: true, maxBodyValueBytes: limit, properties: ["bodyValues"] })).list[0].bodyValues["1"];
	const plain = (result) => ({ value: result.value, isTruncated: result.isTruncated });
	assert.deepEqual(plain(await value(5)), { value: "äö", isTruncated: true });
	assert.deepEqual(plain(await value(6)), { value: "äöü", isTruncated: true });
	assert.deepEqual(plain(await value(8)), { value: "äöüß", isTruncated: false });
	assert.deepEqual(plain(await value(3)), { value: "ä", isTruncated: true });
	assert.deepEqual(plain(await value(0)), { value: "äöüß", isTruncated: false });
});

// Point 9: RFC 8621 §4.1.4 body decomposition (htmlBody includes the text part when no HTML exists).
test("a text-only message exposes its part in both textBody and htmlBody as RFC 8621 §4.1.4 describes", async (t) => {
	const fixture = await setup(t, "INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, text_body, created_at) VALUES ('m_text', 'admin', 'mb-team', 'inbound', 'a@x.test', 'team@example.com', 'Text', 'received', 'hello', 2);");
	const got = await fixture.one("Email/get", { ids: ["m_text"], properties: ["textBody", "htmlBody", "bodyValues"], fetchTextBodyValues: true, fetchHTMLBodyValues: true });
	assert.deepEqual(got.list[0].textBody.map((part) => [part.partId, part.type]), [["1", "text/plain"]]);
	assert.deepEqual(got.list[0].htmlBody.map((part) => [part.partId, part.type]), [["1", "text/plain"]]);
	assert.equal(got.list[0].bodyValues["1"].value, "hello");
});

// Point 10: EmailSubmission/set honours onSuccess* and sendAt/hold refusal; get/query use outbound jobs.
test("EmailSubmission/set leaves the draft by default, honours onSuccessUpdateEmail once, and onSuccessDestroyEmail", async (t) => {
	const fixture = await setup(t);
	mockSend(fixture);
	const ctx = fixture.context();
	const identityId = `${TEAM}~team@example.com`;

	// No onSuccess*: the draft stays, the sent copy is separate, no implicit Email/set response.
	const draftA = await createDraft(fixture);
	assert.equal(fixture.sqlite.prepare("SELECT count(*) AS n FROM messages").get().n, 1, "no sent row after draft create");
	const responseA = await fixture.call([["EmailSubmission/set", { create: { s1: { emailId: draftA.id, identityId } } }, "submitA"]], ctx);
	assert.equal(responseA.methodResponses.length, 1, JSON.stringify(responseA));
	const createdA = responseA.methodResponses[0][1].created.s1;
	assert.equal(createdA.emailId, draftA.id, "submission emailId is the submitted draft id");
	assert.equal(createdA.id, fixture.sends[0].jobId, "submission id is the outbound job id");
	assert.equal(fixture.sqlite.prepare("SELECT status FROM messages WHERE id = ?").get(draftA.id).status, "draft");
	const sentA = fixture.sends[0].sentId;
	assert.deepEqual(Object.keys((await fixture.email(draftA.id, ["mailboxIds"], ctx)).mailboxIds), [DRAFTS]);
	assert.deepEqual(Object.keys((await fixture.email(sentA, ["mailboxIds"], ctx)).mailboxIds), [SENT]);

	// EmailSubmission/get and /query answer from outbound jobs.
	const got = await fixture.one("EmailSubmission/get", { ids: [createdA.id, "missing"] }, ctx);
	assert.deepEqual(got.notFound, ["missing"]);
	assert.equal(got.list[0].id, createdA.id);
	assert.equal(got.list[0].emailId, draftA.id);
	assert.equal(got.list[0].identityId, identityId);
	assert.equal(got.list[0].undoStatus, "final");
	assert.deepEqual(got.list[0].dsnBlobIds, []);
	const queried = await fixture.one("EmailSubmission/query", { filter: { emailIds: [draftA.id] } }, ctx);
	assert.deepEqual(queried.ids, [createdA.id]);
	assert.deepEqual((await fixture.one("EmailSubmission/query", { filter: { identityIds: ["nope"] } }, ctx)).ids, []);

	// Common case: onSuccessUpdateEmail moves the draft to Sent and removes $draft: one message remains, draft id survives.
	const draftB = await createDraft(fixture);
	const beforeB = fixture.sqlite.prepare("SELECT count(*) AS n FROM messages").get().n;
	const responseB = await fixture.call([["EmailSubmission/set", {
		create: { sB: { emailId: draftB.id, identityId } },
		onSuccessUpdateEmail: { "#sB": {
			[`mailboxIds/${DRAFTS}`]: false,
			[`mailboxIds/${SENT}`]: true,
			"keywords/$draft": null,
		} },
	}, "submitB"]], ctx);
	assert.equal(responseB.methodResponses.length, 2, JSON.stringify(responseB));
	assert.deepEqual(responseB.methodResponses[1][0], "Email/set");
	assert.equal(responseB.methodResponses[1][2], "submitB");
	assert.deepEqual(responseB.methodResponses[1][1].updated, { [draftB.id]: null });
	assert.deepEqual(responseB.methodResponses[1][1].destroyed, []);
	assert.equal(fixture.sqlite.prepare("SELECT count(*) AS n FROM messages").get().n, beforeB + 0, "no second sent copy was added");
	const rowB = { ...fixture.sqlite.prepare("SELECT status, private_draft, provider_message_id, folder_id FROM messages WHERE id = ?").get(draftB.id) };
	assert.equal(rowB.status, "sent");
	assert.equal(rowB.private_draft, 0);
	assert.ok(rowB.provider_message_id);
	assert.deepEqual(Object.keys((await fixture.email(draftB.id, ["mailboxIds", "keywords"], ctx)).mailboxIds), [SENT]);
	assert.deepEqual((await fixture.email(draftB.id, ["keywords"], ctx)).keywords.$draft, undefined);
	const sentIds = await fixture.one("Email/query", { filter: { inMailbox: SENT } }, ctx);
	assert.ok(sentIds.ids.includes(draftB.id));
	assert.equal(sentIds.ids.includes(fixture.sends[1].sentId), false, "the server's duplicate sent row was folded into the draft");
	assert.equal(fixture.sqlite.prepare("SELECT message_id FROM outbound_jobs WHERE id = ?").get(fixture.sends[1].jobId).message_id, draftB.id);

	// onSuccessDestroyEmail: the draft goes, the server's sent copy survives.
	const draftC = await createDraft(fixture);
	const responseC = await fixture.call([["EmailSubmission/set", {
		create: { sC: { emailId: draftC.id, identityId } },
		onSuccessDestroyEmail: ["#sC"],
	}, "submitC"]], ctx);
	assert.equal(responseC.methodResponses.length, 2, JSON.stringify(responseC));
	assert.deepEqual(responseC.methodResponses[1][1].destroyed, [draftC.id]);
	assert.equal(fixture.sqlite.prepare("SELECT count(*) AS n FROM messages WHERE id = ?").get(draftC.id).n, 0);
	const sentC = fixture.sends[2].sentId;
	assert.equal(fixture.sqlite.prepare("SELECT status FROM messages WHERE id = ?").get(sentC).status, "sent");
	assert.equal(responseC.methodResponses[0][1].created.sC.emailId, draftC.id);
	// The destroyed draft's submission still answers with its emailId, as RFC 8621 §7.5 allows.
	const gotC = await fixture.one("EmailSubmission/get", { ids: [responseC.methodResponses[0][1].created.sC.id] }, ctx);
	assert.equal(gotC.list[0].emailId, draftC.id);
});

test("a sendAt or envelope hold the server cannot do is refused, not ignored", async (t) => {
	const fixture = await setup(t);
	mockSend(fixture);
	const ctx = fixture.context();
	const identityId = `${TEAM}~team@example.com`;
	const draft = await createDraft(fixture);

	const future = await fixture.one("EmailSubmission/set", { create: { s1: {
		emailId: draft.id,
		identityId,
		sendAt: "2030-01-01T00:00:00Z",
	} } }, ctx);
	assert.equal(future.created?.s1, undefined);
	assert.equal(future.notCreated.s1.type, "invalidProperties");
	assert.deepEqual(future.notCreated.s1.properties, ["sendAt"]);
	assert.equal(fixture.sends.length, 0, "a refused submission does not send");

	const hold = await fixture.one("EmailSubmission/set", { create: { s2: {
		emailId: draft.id,
		identityId,
		envelope: {
			mailFrom: { email: "team@example.com", parameters: { HOLDUNTIL: "2030-01-01T00:00:00Z" } },
			rcptTo: [{ email: "carol@external.test", parameters: null }],
		},
	} } }, ctx);
	assert.equal(hold.notCreated.s2.type, "invalidProperties");
	assert.deepEqual(hold.notCreated.s2.properties, ["envelope"]);
	assert.equal(fixture.sends.length, 0);

	const marker = await fixture.one("EmailSubmission/set", { create: { s3: {
		emailId: draft.id,
		identityId,
		hold: true,
	} } }, ctx);
	assert.equal(marker.notCreated.s3.type, "invalidProperties");
	assert.deepEqual(marker.notCreated.s3.properties, ["hold"]);
	assert.equal(fixture.sends.length, 0);

	const cancel = await fixture.one("EmailSubmission/set", { update: { [fixture.sends[0]?.jobId ?? "none"]: { undoStatus: "canceled" } } }, ctx);
	assert.equal(cancel.notUpdated[fixture.sends[0]?.jobId ?? "none"].type, "cannotUnsend");

	const session = await app.buildSession(ctx, "s");
	assert.equal(session.accounts.delegate.accountCapabilities["urn:ietf:params:jmap:submission"].maxDelayedSend, 0);
	const past = await fixture.one("EmailSubmission/set", { create: { s4: {
		emailId: draft.id,
		identityId,
		sendAt: "2020-01-01T00:00:00Z",
	} } }, ctx);
	assert.ok(past.created?.s4, JSON.stringify(past));
});

// Point 11: a draft in Trash keeps $draft and can be restored to Drafts.
test("a draft moved to Trash keeps $draft and can be restored to Drafts", async (t) => {
	const fixture = await setup(t);
	const ctx = fixture.context();
	const draft = await createDraft(fixture);
	assert.deepEqual((await fixture.one("Email/set", { update: { [draft.id]: { mailboxIds: { [TRASH]: true } } } }, ctx)).updated, { [draft.id]: null });
	const trashed = await fixture.email(draft.id, ["mailboxIds", "keywords"], ctx);
	assert.deepEqual(Object.keys(trashed.mailboxIds), [TRASH]);
	assert.equal(trashed.keywords.$draft, true);
	assert.deepEqual((await fixture.one("Email/query", { filter: { hasKeyword: "$draft" } }, ctx)).ids, [draft.id]);
	const refused = await fixture.one("Email/set", { update: { [draft.id]: { mailboxIds: { [INBOX]: true } } } }, ctx);
	assert.equal(refused.notUpdated[draft.id].type, "invalidProperties");
	const restored = await fixture.one("Email/set", { update: { [draft.id]: { mailboxIds: { [DRAFTS]: true } } } }, ctx);
	assert.deepEqual(restored.updated, { [draft.id]: null });
	const row = { ...fixture.sqlite.prepare("SELECT status, private_draft FROM messages WHERE id = ?").get(draft.id) };
	assert.deepEqual(row, { status: "draft", private_draft: 1 });
	const back = await fixture.email(draft.id, ["mailboxIds", "keywords"], ctx);
	assert.deepEqual(Object.keys(back.mailboxIds), [DRAFTS]);
	assert.equal(back.keywords.$draft, true);
});

// Point 12: root thread numbers are exact distinct thread counts over the whole mailbox.
test("root totalThreads and unreadThreads count threads once, not once per place", async (t) => {
	const fixture = await setup(t, `
		INSERT INTO folders (id, user_id, mailbox_id, name, color, parent_id, sort_order, created_at) VALUES ('f1', 'admin', 'mb-team', 'Work', '#2563eb', NULL, 0, 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, folder_id, read, thread_id, created_at) VALUES
			('m_inbox', 'admin', 'mb-team', 'inbound', 'a@x.test', 'team@example.com', 'Inbox', 'received', NULL, 0, 't1', 2),
			('m_folder', 'admin', 'mb-team', 'inbound', 'a@x.test', 'team@example.com', 'Folder', 'received', 'f1', 0, 't1', 3),
			('m_other', 'admin', 'mb-team', 'inbound', 'b@x.test', 'team@example.com', 'Other', 'received', NULL, 1, 't2', 4);
	`);
	const list = (await fixture.one("Mailbox/get", {})).list;
	const byId = new Map(list.map((item) => [item.id, item]));
	assert.deepEqual(
		{ total: byId.get(TEAM).totalEmails, threads: byId.get(TEAM).totalThreads, unreadThreads: byId.get(TEAM).unreadThreads },
		{ total: 3, threads: 2, unreadThreads: 1 },
	);
	assert.deepEqual(
		{ total: byId.get(INBOX).totalEmails, threads: byId.get(INBOX).totalThreads, unreadThreads: byId.get(INBOX).unreadThreads },
		{ total: 2, threads: 2, unreadThreads: 1 },
	);
	assert.deepEqual(
		{ total: byId.get(`${TEAM}~f~f1`).totalEmails, threads: byId.get(`${TEAM}~f~f1`).totalThreads, unreadThreads: byId.get(`${TEAM}~f~f1`).unreadThreads },
		{ total: 1, threads: 1, unreadThreads: 1 },
	);
});

// Sort order: system folders before own folders; own folders in the web app's stored order.
test("system folders sort before own folders and own folders follow the web app order", async (t) => {
	const fixture = await setup(t, `
		INSERT INTO folders (id, user_id, mailbox_id, name, color, parent_id, sort_order, created_at) VALUES
			('f_z', 'admin', 'mb-team', 'Zebra', '#2563eb', NULL, 0, 1),
			('f_a', 'admin', 'mb-team', 'Alpha', '#2563eb', NULL, 1, 1),
			('f_b', 'admin', 'mb-team', 'Beta', '#2563eb', NULL, 2, 1);
	`);
	const list = (await fixture.one("Mailbox/get", {})).list;
	const byId = new Map(list.map((item) => [item.id, item]));
	const systemSorts = ["inbox", "drafts", "sent", "archive", "junk", "trash"].map((role) => byId.get(`${TEAM}~${role}`).sortOrder);
	assert.deepEqual(systemSorts, [1, 2, 3, 4, 5, 6]);
	const folderSorts = ["f_z", "f_a", "f_b"].map((id) => byId.get(`${TEAM}~f~${id}`).sortOrder);
	assert.deepEqual(folderSorts, [7, 8, 9]);
	assert.ok(Math.max(...systemSorts) < Math.min(...folderSorts));
	const query = await fixture.one("Mailbox/query", { filter: { parentId: TEAM }, sort: [{ property: "sortOrder", isAscending: true }] });
	const folderOrder = query.ids.filter((id) => id.startsWith(`${TEAM}~f~`));
	assert.deepEqual(folderOrder, [`${TEAM}~f~f_z`, `${TEAM}~f~f_a`, `${TEAM}~f~f_b`]);
	const created = await fixture.one("Mailbox/set", { create: { f: { name: "Last", parentId: TEAM, sortOrder: 3 } } });
	assert.equal(created.created.f.sortOrder, 10);
});

// Point 13: announced limits are enforced with the right errors.
test("announced limits are enforced: maxObjectsInSet, maxObjectsInGet, maxSizeRequest (chunked) and maxSizeAttachmentsPerEmail", async (t) => {
	const fixture = await setup(t, "INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, created_at) VALUES ('m1', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Hello', 'received', 2);");
	const ctx = fixture.context();

	const tooManySet = await fixture.call([["Email/set", { destroy: Array.from({ length: 101 }, (_, i) => `m${i}`) }, "s"]]);
	assert.equal(tooManySet.methodResponses[0][0], "error");
	assert.equal(tooManySet.methodResponses[0][1].type, "requestTooLarge");
	const mixedSet = await fixture.call([["Email/set", {
		update: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`u${i}`, { "keywords/$seen": true }])),
		destroy: Array.from({ length: 41 }, (_, i) => `d${i}`),
	}, "s"]]);
	assert.equal(mixedSet.methodResponses[0][1].type, "requestTooLarge");

	const tooManyGet = await fixture.call([["Mailbox/get", { ids: Array.from({ length: 201 }, (_, i) => `mb-${i}`) }, "g"]]);
	assert.equal(tooManyGet.methodResponses[0][0], "error");
	assert.equal(tooManyGet.methodResponses[0][1].type, "requestTooLarge");
	const tooManyLabelGet = await fixture.call([["Label/get", { ids: Array.from({ length: 201 }, (_, i) => `l-${i}`) }, "g"]]);
	assert.equal(tooManyLabelGet.methodResponses[0][1].type, "requestTooLarge");

	// A request over maxSizeRequest is refused even without Content-Length (a chunked body).
	globalThis.jmapEnv = fixture.env;
	globalThis.jmapAuth = ctx.auth;
	const big = "x".repeat(app.LIMITS.maxSizeRequest + 1);
	const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(big)); controller.close(); } });
	const chunked = await app.handleJmapRequest(new Request("http://localhost/jmap/api", {
		method: "POST",
		headers: { Authorization: "Bearer good", "Content-Type": "application/json" },
		body: stream,
		duplex: "half",
	}), fixture.env);
	assert.equal(chunked.status, 400);
	const problem = await chunked.json();
	assert.equal(problem.type, "urn:ietf:params:jmap:error:limit");
	assert.equal(problem.limit, "maxSizeRequest");

	// More than maxSizeAttachmentsPerEmail (the 20 MiB announced in the Session) but under the old 100 MB admin cap.
	const originalGet = fixture.env.BUCKET.get.bind(fixture.env.BUCKET);
	const fake = (size) => ({
		size,
		customMetadata: { name: "big.bin" },
		httpMetadata: { contentType: "application/octet-stream" },
		body: { cancel: async () => undefined },
		arrayBuffer: async () => new ArrayBuffer(size),
	});
	fixture.env.BUCKET.get = async (key) => typeof key === "string" && key.includes("jmap-uploads") ? fake(7_000_000) : originalGet(key);
	const draft = await fixture.one("Email/set", { create: { d: {
		mailboxIds: { [DRAFTS]: true },
		from: [{ email: "team@example.com" }],
		subject: "Too big",
		bodyValues: { t: { value: "body" } },
		textBody: [{ partId: "t" }],
		attachments: [{ blobId: "up~upl_a" }, { blobId: "up~upl_b" }, { blobId: "up~upl_c" }],
	} } }, ctx);
	assert.equal(draft.notCreated.d.type, "tooLarge");
	assert.equal(fixture.sqlite.prepare("SELECT count(*) AS n FROM messages WHERE subject = 'Too big'").get().n, 0);
	fixture.env.BUCKET.get = originalGet;
});

// Point 14: unknown create properties are invalidProperties; Label/get honours properties; Label has mailboxId.
test("unknown create properties are rejected, Label objects carry mailboxId and Label/get picks properties", async (t) => {
	const fixture = await setup(t);
	fixture.sqlite.exec("INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('fld_x', 'admin', 'mb-team', 'X', 1)");
	const ctx = fixture.context();
	const mailboxCreate = await fixture.one("Mailbox/set", { create: { f: { name: "Colored", parentId: TEAM, color: "#ff0000" } } }, ctx);
	assert.equal(mailboxCreate.notCreated.f.type, "invalidProperties");
	assert.deepEqual(mailboxCreate.notCreated.f.properties, ["color"]);
	assert.equal((await fixture.one("Mailbox/query", { filter: { name: "Colored" } }, ctx)).ids.length, 0);

	const labelCreate = await fixture.one("Label/set", { create: { l: { name: "Bogus", bogus: true } } }, ctx);
	assert.equal(labelCreate.notCreated.l.type, "invalidProperties");
	assert.deepEqual(labelCreate.notCreated.l.properties, ["bogus"]);
	assert.equal(fixture.sqlite.prepare("SELECT count(*) AS n FROM labels").get().n, 0);

	const created = await fixture.one("Label/set", { create: { l: { name: "Invoices", mailboxId: TEAM, color: "#dc2626" } } }, ctx);
	assert.ok(created.created?.l?.id, JSON.stringify(created));
	assert.equal(created.created.l.mailboxId, TEAM);
	const picked = await fixture.one("Label/get", { properties: ["name", "mailboxId"] }, ctx);
	assert.deepEqual(Object.keys(picked.list[0]).sort(), ["id", "mailboxId", "name"]);
	assert.equal(picked.list[0].mailboxId, TEAM);
	const badProperty = await fixture.call([["Label/get", { properties: ["bogus"] }, "c"]], ctx);
	assert.equal(badProperty.methodResponses[0][0], "error");
	assert.equal(badProperty.methodResponses[0][1].type, "invalidArguments");
});

// Point 15: only unknown types send nothing but pings and flush headers even with ping=0.
test("EventSource unknown types flush headers at once and send no state event, pings still work", async (t) => {
	const fixture = await setup(t);
	const ctx = fixture.context();
	globalThis.jmapEnv = fixture.env;
	globalThis.jmapAuth = ctx.auth;
	const open = async (query) => app.handleJmapRequest(new Request(`http://localhost/jmap/eventsource?${query}`, {
		headers: { Authorization: "Bearer good" },
	}), fixture.env);

	const stream = await open("types=Bogus&ping=0");
	assert.equal(stream.status, 200);
	assert.match(stream.headers.get("content-type"), /text\/event-stream/);
	const reader = stream.body.getReader();
	const first = await Promise.race([
		reader.read(),
		new Promise((_, reject) => setTimeout(() => reject(new Error("headers/buffer did not flush")), 1000)),
	]);
	assert.equal(first.done, false);
	assert.equal(first.value.byteLength, 0, "no event bytes are sent for unknown types");
	await reader.cancel();

	// A ping still arrives at the requested interval and no state event is ever emitted.
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const timed = await open("types=Bogus&ping=10");
	const timedReader = timed.body.getReader();
	await timedReader.read();
	for (let i = 0; i < 5; i += 1) t.mock.timers.tick(2000);
	await new Promise((resolve) => setImmediate(resolve));
	const ping = new TextDecoder().decode((await timedReader.read()).value);
	assert.match(ping, /^event: ping\ndata: \{"interval": 10\}\n\n$/);
	await timedReader.cancel();
	t.mock.timers.reset();
});

// EventSource and apiUrl use the same authentication; no token in the address.
test("EventSource and apiUrl share the Authorization authentication and query tokens are refused", async (t) => {
	const fixture = await setup(t);
	const ctx = fixture.context();
	globalThis.jmapEnv = fixture.env;
	globalThis.jmapAuth = ctx.auth;
	const noAuth = await app.handleJmapRequest(new Request("http://localhost/jmap/eventsource?types=Email&access_token=good", {}), fixture.env);
	assert.equal(noAuth.status, 401);
	const api = await app.handleJmapRequest(new Request("http://localhost/jmap/api", {
		method: "POST",
		headers: { Authorization: "Bearer good", "Content-Type": "application/json" },
		body: JSON.stringify({ using: ["urn:ietf:params:jmap:core"], methodCalls: [["Core/echo", { ok: true }, "c"]] }),
	}), fixture.env);
	assert.equal(api.status, 200);
	const session = await app.buildSession(ctx, "s");
	assert.match(session.eventSourceUrl, /\?types=\{types\}&closeafter=\{closeafter\}&ping=\{ping\}$/);
	assert.equal(session.eventSourceUrl.includes("token"), false);
});

// Spam training: moving to/from Spam and $junk/$notjunk teach the filter like the web app.
test("moving mail to or from Spam and setting $junk/$notjunk records spam feedback", async (t) => {
	const fixture = await setup(t, `
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, created_at) VALUES
			('m_move', 'admin', 'mb-team', 'inbound', 'spammer@external.test', 'team@example.com', 'One', 'received', 2),
			('m_kw', 'admin', 'mb-team', 'inbound', 'spammer2@external.test', 'team@example.com', 'Two', 'received', 3);
	`);
	const ctx = fixture.context();
	const feedback = (id) => ({ ...fixture.sqlite.prepare("SELECT classification FROM spam_feedback WHERE message_id = ?").get(id) });
	const reputation = (email) => ({ ...fixture.sqlite.prepare("SELECT spam_count, ham_count FROM spam_reputation WHERE type = 'email' AND key = ?").get(email) });

	assert.deepEqual((await fixture.one("Email/set", { update: { m_move: { mailboxIds: { [SPAM]: true } } } }, ctx)).updated, { m_move: null });
	assert.equal(fixture.sqlite.prepare("SELECT status FROM messages WHERE id = 'm_move'").get().status, "spam");
	assert.deepEqual(feedback("m_move"), { classification: "spam" });
	assert.deepEqual(reputation("spammer@external.test"), { spam_count: 1, ham_count: 0 });

	assert.deepEqual((await fixture.one("Email/set", { update: { m_move: { mailboxIds: { [INBOX]: true } } } }, ctx)).updated, { m_move: null });
	assert.equal(fixture.sqlite.prepare("SELECT status FROM messages WHERE id = 'm_move'").get().status, "received");
	assert.deepEqual(feedback("m_move"), { classification: "ham" });
	assert.deepEqual(reputation("spammer@external.test"), { spam_count: 0, ham_count: 1 });

	assert.deepEqual((await fixture.one("Email/set", { update: { m_kw: { "keywords/$junk": true } } }, ctx)).updated, { m_kw: null });
	assert.equal(fixture.sqlite.prepare("SELECT status FROM messages WHERE id = 'm_kw'").get().status, "spam");
	assert.deepEqual(feedback("m_kw"), { classification: "spam" });
	assert.equal(fixture.sqlite.prepare("SELECT count(*) AS n FROM labels").get().n, 0, "$junk is not a label");

	assert.deepEqual((await fixture.one("Email/set", { update: { m_kw: { "keywords/$notjunk": true } } }, ctx)).updated, { m_kw: null });
	assert.equal(fixture.sqlite.prepare("SELECT status FROM messages WHERE id = 'm_kw'").get().status, "received");
	assert.deepEqual(feedback("m_kw"), { classification: "ham" });
	assert.equal(fixture.sqlite.prepare("SELECT count(*) AS n FROM labels").get().n, 0, "$notjunk is not a label");
});
