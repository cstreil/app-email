import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "../../../tests/helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("jmap-failed-submission", `
	export { processRequest } from "./extensions/plugin-app-email/src/jmap/processor.ts";
	export { storeUpload } from "./extensions/plugin-app-email/src/jmap/blobs.ts";
	export { resetStateCache } from "./extensions/plugin-app-email/src/jmap/state-cache.ts";
	export { FileBucket } from "./server/runtime/file-bucket.ts";
	export { messages, outboundJobs } from "./src/db/schema/index.ts";
`, {});

const TEAM = "mb-team";
const DRAFTS = `${TEAM}~drafts`;
const SENT = `${TEAM}~sent`;
const TRASH = `${TEAM}~trash`;
const IDENTITY = `${TEAM}~team@example.com`;
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];

async function setup(t) {
	const { env, db, sqlite } = await newDatabase(t, sharedMailboxSeed("full_access"));
	sqlite.exec("UPDATE domains SET sending_provider = 'cloudflare' WHERE id = 'domain-1'");
	const bucketDir = mkdtempSync(join(tmpdir(), "mailflare-jmap-failed-"));
	env.BUCKET = new app.FileBucket(bucketDir);
	env.APP_URL = "https://mail.example.com";
	t.after(() => rmSync(bucketDir, { recursive: true, force: true }));
	let behavior = "accept";
	const sends = [];
	env.EMAIL = {
		send: async (message) => {
			sends.push(message);
			if (behavior === "refuse") throw Object.assign(new Error('Invalid "to" field.'), { status: 422, name: "validation_error", code: "validation_error" });
			if (behavior === "down") throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
			if (behavior === "limit") throw Object.assign(new Error("Cloudflare Email Sending failed (403): 10208 recipient plan restricted"), { code: 10208, status: 403 });
			if (behavior === "timeout") throw Object.assign(new Error("send timeout after handover"), { code: "ETIMEDOUT" });
			return { messageId: `<sent-${sends.length}@example.com>` };
		},
	};
	const context = (userId = "delegate", overrides = {}) => {
		const user = { id: userId, email: `${userId}@example.com`, role: userId === "admin" ? "admin" : "user", name: userId === "admin" ? "Admin" : "Delegate" };
		return {
			env, db, accountId: userId, origin: "https://mail.example.com", createdIds: {}, memo: undefined,
			auth: { keyId: "key", keyKind: "app", userId, email: `${userId}@example.com`, user, scopes: ["jmap"], mailboxIds: null },
			...overrides,
		};
	};
	const call = (methodCalls, ctx = context()) => app.processRequest(ctx, { using: USING, methodCalls });
	const one = async (name, args, ctx = context()) => {
		const response = await call([[name, args, "c"]], ctx);
		assert.equal(response.methodResponses[0][0], name, JSON.stringify(response));
		return response.methodResponses[0][1];
	};
	const createDraft = async (overrides = {}) => {
		const created = await one("Email/set", { create: { d: {
			mailboxIds: { [DRAFTS]: true },
			from: [{ email: "team@example.com" }],
			to: [{ name: "Bad", email: "Bad@Example.Net" }],
			subject: "Draft subject",
			bodyValues: { t: { value: "Draft body" } },
			textBody: [{ partId: "t" }],
			...overrides,
		} } });
		const draft = created.created?.d;
		assert.ok(draft?.id, JSON.stringify(created));
		return draft;
	};
	const submit = (emailId, extra = {}, ctx = context()) => call([["EmailSubmission/set", { create: { s: { emailId, identityId: IDENTITY } }, ...extra }, "submit"]], ctx);
	const draftState = async (draftId) => {
		const email = await one("Email/get", { ids: [draftId], properties: ["mailboxIds", "keywords", "blobId", "size", "attachments"] });
		assert.equal(email.list.length, 1);
		return email.list[0];
	};
	const messageCount = () => sqlite.prepare("SELECT count(*) AS n FROM messages").get().n;
	const jobs = () => sqlite.prepare("SELECT id, message_id, status, error, payload FROM outbound_jobs ORDER BY created_at, rowid").all();
	const mailboxCounts = async () => {
		const list = (await one("Mailbox/get", {})).list;
		return {
			account: list.find((item) => item.id === TEAM),
			drafts: list.find((item) => item.id === DRAFTS),
			sent: list.find((item) => item.id === SENT),
		};
	};
	return { env, db, sqlite, sends, setBehavior: (value) => { behavior = value; }, context, call, one, createDraft, submit, draftState, messageCount, jobs, mailboxCounts, t };
}

/** A database proxy that fails one specific query after the provider accepted the mail. */
function brokenDb(db, { breakJobLookup = false, breakThreadUpdate = false, breakJobUpdate = false } = {}) {
	const wrapLinked = (builder, onOrderBy) => new Proxy(builder, {
		get(target, property) {
			if (property === "orderBy" && onOrderBy) return () => { throw new Error("job lookup failed"); };
			const value = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			return (...args) => {
				const result = value.apply(target, args);
				if (property === "then" || property === "catch" || property === "finally" || !result || typeof result !== "object") return result;
				return wrapLinked(result, onOrderBy);
			};
		},
	});
	return new Proxy(db, {
		get(target, property) {
			if (property === "select") {
				return (...args) => {
					const builder = target.select(...args);
					return new Proxy(builder, {
						get(inner, key) {
							if (key === "from") {
								return (table) => {
									const linked = inner.from(table);
									return breakJobLookup && table === app.outboundJobs ? wrapLinked(linked, true) : linked;
								};
							}
							const value = Reflect.get(inner, key, inner);
							return typeof value === "function" ? value.bind(inner) : value;
						},
					});
				};
			}
			if (property === "update" && (breakThreadUpdate || breakJobUpdate)) {
				return (table) => {
					const builder = target.update(table);
					const shouldBreak = (breakThreadUpdate && table === app.messages) || (breakJobUpdate && table === app.outboundJobs);
					if (!shouldBreak) return builder;
					return new Proxy(builder, {
						get(inner, key) {
							if (key === "set") return () => { throw new Error(table === app.outboundJobs ? "job update failed" : "thread update failed"); };
							const value = Reflect.get(inner, key, inner);
							return typeof value === "function" ? value.bind(inner) : value;
						},
					});
				};
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

test("a refused recipient leaves the draft exactly as it was, creates no message, and keeps the failed job without a message", async (t) => {
	const fixture = await setup(t);
	const upload = await app.storeUpload(fixture.context(), new TextEncoder().encode("attachment").buffer, "text/plain", "note.txt");
	const draft = await fixture.createDraft({ attachments: [{ blobId: upload.blobId, name: "note.txt", type: "text/plain", disposition: "attachment" }] });
	const before = {
		email: await fixture.draftState(draft.id),
		attachments: fixture.sqlite.prepare("SELECT id, message_id, filename, content_type, size, disposition, r2_key FROM message_attachments ORDER BY id").all(),
		count: fixture.messageCount(),
	};
	fixture.setBehavior("refuse");
	const response = await fixture.call([["EmailSubmission/set", {
		create: { s: { emailId: draft.id, identityId: IDENTITY } },
		onSuccessUpdateEmail: { "#s": { [`mailboxIds/${DRAFTS}`]: false, [`mailboxIds/${SENT}`]: true, "keywords/$draft": null } },
		onSuccessDestroyEmail: ["#s"],
	}, "submit"]]);
	assert.equal(response.methodResponses.length, 1, "no implicit Email/set runs on failure");
	assert.deepEqual(response.methodResponses[0][1].created, {});
	assert.deepEqual(response.methodResponses[0][1].notCreated.s, { type: "invalidRecipients", description: 'Invalid "to" field.', invalidRecipients: ["Bad@Example.Net"] });
	assert.equal(fixture.messageCount(), before.count, "no new row, failed or sent");
	assert.deepEqual(await fixture.draftState(draft.id), before.email);
	assert.deepEqual(fixture.sqlite.prepare("SELECT id, message_id, filename, content_type, size, disposition, r2_key FROM message_attachments ORDER BY id").all(), before.attachments);
	assert.ok(await fixture.env.BUCKET.get(before.attachments[0].r2_key), "the draft's attachment object is still in storage");
	const row = fixture.sqlite.prepare("SELECT status, private_draft, folder_id FROM messages WHERE id = ?").get(draft.id);
	assert.deepEqual({ ...row }, { status: "draft", private_draft: 1, folder_id: null });
	const jobs = fixture.jobs();
	assert.equal(jobs.length, 1, "the refused submission records exactly one failed job");
	const [job] = jobs;
	assert.equal(job.status, "failed");
	assert.equal(job.message_id, null, "the failed job stays findable without a message");
	assert.equal(JSON.parse(job.error).detail, 'Invalid "to" field.');
	assert.equal(JSON.parse(job.payload).jmapSubmission.emailId, draft.id);
});

test("a provider that is down before acceptance leaves no failed message and keeps the failure in outbound_jobs", async (t) => {
	const fixture = await setup(t);
	const draft = await fixture.createDraft({ to: [{ email: "carol@external.test" }] });
	fixture.setBehavior("down");
	const response = await fixture.submit(draft.id);
	const result = response.methodResponses[0][1];
	assert.deepEqual(result.created, {});
	assert.equal(result.notCreated.s.type, "forbidden");
	assert.match(result.notCreated.s.description, /ECONNREFUSED/);
	assert.equal(fixture.messageCount(), 1);
	assert.equal((await fixture.draftState(draft.id)).keywords.$draft, true);
	const [job] = fixture.jobs();
	assert.equal(job.status, "failed");
	assert.equal(job.message_id, null);
	const failure = JSON.parse(job.error);
	assert.equal(failure.kind, "temporary");
	assert.equal(failure.retrySafe, true);
	assert.match(failure.detail, /ECONNREFUSED/);
});

test("a provider limit refusal leaves the draft and stores the reference in the failed job", async (t) => {
	const fixture = await setup(t);
	const draft = await fixture.createDraft({ to: [{ email: "carol@external.test" }] });
	fixture.setBehavior("limit");
	const response = await fixture.submit(draft.id);
	assert.equal(response.methodResponses[0][1].notCreated.s.type, "forbidden");
	assert.equal(fixture.messageCount(), 1);
	const [job] = fixture.jobs();
	assert.equal(job.status, "failed");
	assert.equal(job.message_id, null);
	const failure = JSON.parse(job.error);
	assert.equal(failure.kind, "rejected");
	assert.equal(failure.reference, "Cloudflare 10208");
});

test("a local limit refusal before storage leaves the draft and records only the failed job", async (t) => {
	const fixture = await setup(t);
	const many = Array.from({ length: 51 }, (_, index) => ({ email: `guest${index}@external.test` }));
	const draft = await fixture.createDraft({ to: many });
	const response = await fixture.submit(draft.id);
	const error = response.methodResponses[0][1].notCreated.s;
	assert.equal(error.type, "forbidden");
	assert.match(error.description, /at most 50 recipients/);
	assert.equal(fixture.messageCount(), 1);
	const [job] = fixture.jobs();
	assert.equal(job.status, "failed");
	assert.equal(job.message_id, null);
	assert.equal(JSON.parse(job.error).kind, "preparation");
	assert.equal(JSON.parse(job.payload).jmapSubmission.emailId, draft.id);
	assert.equal((await fixture.draftState(draft.id)).keywords.$draft, true);
	assert.equal(fixture.sends.length, 0);
});

test("a successful submission folds the draft as before and creates no failed job", async (t) => {
	const fixture = await setup(t);
	const draft = await fixture.createDraft({ to: [{ email: "carol@external.test" }] });
	const response = await fixture.call([["EmailSubmission/set", {
		create: { s: { emailId: draft.id, identityId: IDENTITY } },
		onSuccessUpdateEmail: { "#s": { [`mailboxIds/${DRAFTS}`]: false, [`mailboxIds/${SENT}`]: true, "keywords/$draft": null } },
	}, "submit"]]);
	assert.equal(response.methodResponses.length, 2);
	const submission = response.methodResponses[0][1].created.s;
	assert.ok(submission.id);
	assert.deepEqual(response.methodResponses[1][1].updated, { [draft.id]: null });
	assert.equal(fixture.messageCount(), 1);
	const row = fixture.sqlite.prepare("SELECT status, provider_message_id FROM messages WHERE id = ?").get(draft.id);
	assert.equal(row.status, "sent");
	assert.ok(row.provider_message_id);
	assert.equal(fixture.sends.length, 1);
	const [job] = fixture.jobs();
	assert.equal(job.status, "sent");
	assert.equal(job.message_id, draft.id);
});

test("creating and submitting in one request refuses without leaving a failed copy, and the created draft stays", async (t) => {
	const fixture = await setup(t);
	fixture.setBehavior("refuse");
	const response = await fixture.call([
		["Email/set", { create: { d: {
			mailboxIds: { [DRAFTS]: true },
			from: [{ email: "team@example.com" }],
			to: [{ name: "Bad", email: "Bad@Example.Net" }],
			subject: "One request",
			bodyValues: { t: { value: "Body" } },
			textBody: [{ partId: "t" }],
		} } }, "create"],
		["EmailSubmission/set", { create: { s: { emailId: "#d", identityId: IDENTITY } } }, "submit"],
	]);
	const draftId = response.methodResponses[0][1].created.d.id;
	assert.equal(response.methodResponses.length, 2, "no implicit Email/set response");
	assert.deepEqual(response.methodResponses[1][1].notCreated.s, { type: "invalidRecipients", description: 'Invalid "to" field.', invalidRecipients: ["Bad@Example.Net"] });
	assert.equal(fixture.messageCount(), 1);
	const draft = await fixture.draftState(draftId);
	assert.deepEqual(Object.keys(draft.mailboxIds), [DRAFTS]);
	assert.equal(draft.keywords.$draft, true);
	const [job] = fixture.jobs();
	assert.equal(job.status, "failed");
	assert.equal(job.message_id, null);
	assert.equal(JSON.parse(job.payload).jmapSubmission.emailId, draftId);
});

test("a refused submission cancels out of the changes feed while keeping the destroyed entry for clients that saw the queued copy", async (t) => {
	const fixture = await setup(t);
	const draft = await fixture.createDraft({ to: [{ email: "carol@external.test" }] });
	const stateBefore = (await fixture.one("Email/get", { ids: [] })).state;
	const countsBefore = await fixture.mailboxCounts();
	fixture.setBehavior("refuse");
	await fixture.submit(draft.id);
	const changes = await fixture.one("Email/changes", { sinceState: stateBefore });
	assert.deepEqual({ created: changes.created, updated: changes.updated, destroyed: changes.destroyed }, { created: [], updated: [], destroyed: [] }, "created and destroyed cancel for clients from before");
	assert.deepEqual(await fixture.mailboxCounts(), countsBefore);
	const sent = await fixture.one("Email/query", { filter: { inMailbox: SENT } });
	assert.deepEqual(sent.ids, []);
	const drafts = await fixture.one("Email/query", { filter: { inMailbox: DRAFTS } });
	assert.deepEqual(drafts.ids, [draft.id]);
	const destroyedRow = fixture.sqlite.prepare(
		"SELECT seq, object_id FROM jmap_changes WHERE object_type = 'email' AND change = 'destroyed' AND object_id <> ? ORDER BY seq DESC LIMIT 1",
	).get(draft.id);
	assert.ok(destroyedRow, "the destroyed change entry is kept");
	const createdRow = fixture.sqlite.prepare(
		"SELECT seq FROM jmap_changes WHERE object_type = 'email' AND change = 'created' AND object_id = ?",
	).get(destroyedRow.object_id);
	assert.ok(createdRow && createdRow.seq < destroyedRow.seq);
	const [, , fingerprint] = stateBefore.split(":");
	const seenQueued = await fixture.one("Email/changes", { sinceState: `c1:${createdRow.seq}:${fingerprint}` });
	assert.ok(seenQueued.destroyed.includes(destroyedRow.object_id), "a client that saw the queued copy is told it is destroyed");
});

test("retrying the same draft after a refusal succeeds once and keeps the old failed job", async (t) => {
	const fixture = await setup(t);
	const draft = await fixture.createDraft({ to: [{ email: "carol@external.test" }] });
	fixture.setBehavior("refuse");
	const failed = await fixture.submit(draft.id);
	assert.equal(failed.methodResponses[0][1].notCreated.s.type, "invalidRecipients");
	assert.equal(fixture.messageCount(), 1);
	fixture.setBehavior("accept");
	const retried = await fixture.call([["EmailSubmission/set", {
		create: { s: { emailId: draft.id, identityId: IDENTITY } },
		onSuccessUpdateEmail: { "#s": { [`mailboxIds/${DRAFTS}`]: false, [`mailboxIds/${SENT}`]: true, "keywords/$draft": null } },
	}, "submit"]]);
	assert.ok(retried.methodResponses[0][1].created.s?.id);
	assert.equal(fixture.messageCount(), 1);
	const row = fixture.sqlite.prepare("SELECT status, provider_message_id FROM messages WHERE id = ?").get(draft.id);
	assert.equal(row.status, "sent");
	const sent = fixture.sqlite.prepare("SELECT count(*) AS n FROM outbound_jobs WHERE status = 'sent'").get().n;
	assert.equal(sent, 1);
	const all = fixture.jobs();
	assert.equal(all.length, 2);
	const old = all.find((job) => job.status === "failed");
	assert.equal(old.message_id, null);
});

test("a timeout after handover keeps the failed copy for the web view instead of pretending it was refused", async (t) => {
	const fixture = await setup(t);
	const draft = await fixture.createDraft({ to: [{ email: "carol@external.test" }] });
	fixture.setBehavior("timeout");
	const response = await fixture.submit(draft.id);
	assert.equal(response.methodResponses[0][1].notCreated.s.type, "forbidden");
	assert.equal(fixture.messageCount(), 2, "the uncertain copy remains visible to the web app");
	const failed = fixture.sqlite.prepare("SELECT id FROM messages WHERE status = 'failed'").get();
	assert.ok(failed?.id);
	const [job] = fixture.jobs();
	assert.equal(job.status, "failed");
	assert.equal(job.message_id, failed.id);
	const failure = JSON.parse(job.error);
	assert.equal(failure.kind, "temporary");
	assert.equal(failure.retrySafe, false);
});

test("old failed outbound rows are not listed in JMAP Sent but appear in Drafts with $draft", async (t) => {
	const fixture = await setup(t);
	fixture.sqlite.prepare(
		"INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, created_at) VALUES ('old-failed', 'delegate', ?, 'outbound', 'team@example.com', 'x@external.test', 'Old failure', 'failed', 1, 1)",
	).run(TEAM);
	const sent = await fixture.one("Email/query", { filter: { inMailbox: SENT } });
	assert.equal(sent.ids.includes("old-failed"), false);
	const drafts = await fixture.one("Email/query", { filter: { inMailbox: DRAFTS } });
	assert.equal(drafts.ids.includes("old-failed"), true);
	const draftKeyword = await fixture.one("Email/query", { filter: { hasKeyword: "$draft" } });
	assert.equal(draftKeyword.ids.includes("old-failed"), true);
	const email = await fixture.one("Email/get", { ids: ["old-failed"], properties: ["mailboxIds", "keywords"] });
	assert.deepEqual(Object.keys(email.list[0].mailboxIds), [DRAFTS]);
	assert.equal(email.list[0].keywords.$draft, true);
	const counts = await fixture.mailboxCounts();
	assert.equal(counts.sent.totalEmails, 0);
	assert.equal(counts.drafts.totalEmails, 1);
	assert.equal(fixture.sqlite.prepare("SELECT status FROM messages WHERE id = 'old-failed'").get().status, "failed", "the web view keeps its failed row");
});

test("moving a failed row to Trash makes it private and tells other shared-mailbox readers it is gone", async (t) => {
	const fixture = await setup(t);
	fixture.sqlite.prepare(
		"INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, private_draft, created_at) VALUES ('old-private', 'admin', ?, 'outbound', 'team@example.com', 'x@external.test', 'Old failure', 'failed', 1, 0, 1)",
	).run(TEAM);
	const delegate = fixture.context("delegate");
	const admin = fixture.context("admin");
	const before = await fixture.one("Email/get", { ids: ["old-private"], properties: ["mailboxIds", "keywords"] }, delegate);
	assert.deepEqual(Object.keys(before.list[0].mailboxIds), [DRAFTS]);
	const delegateState = (await fixture.one("Email/get", { ids: [] }, delegate)).state;
	const moved = await fixture.one("Email/set", { update: { "old-private": { mailboxIds: { [DRAFTS]: false, [TRASH]: true } } } }, admin);
	assert.equal(moved.updated["old-private"], null, JSON.stringify(moved));
	const row = fixture.sqlite.prepare("SELECT status, private_draft FROM messages WHERE id = 'old-private'").get();
	assert.deepEqual({ ...row }, { status: "trash", private_draft: 1 });
	const after = await fixture.one("Email/get", { ids: ["old-private"] }, delegate);
	assert.deepEqual(after.list, []);
	assert.deepEqual(after.notFound, ["old-private"]);
	const changes = await fixture.one("Email/changes", { sinceState: delegateState }, delegate);
	assert.ok(changes.destroyed.includes("old-private"), "another reader is told the now-private row is gone");
});

test("a job lookup failure after the provider accepted the mail still reports the submission as created", async (t) => {
	const fixture = await setup(t);
	const draft = await fixture.createDraft({ to: [{ email: "carol@external.test" }] });
	const logs = [];
	t.mock.method(console, "error", (...args) => logs.push(args.map(String).join(" ")));
	const ctx = { ...fixture.context(), db: brokenDb(fixture.db, { breakJobLookup: true }) };
	const response = await fixture.submit(draft.id, {}, ctx);
	const result = response.methodResponses[0][1];
	assert.deepEqual(result.notCreated, {});
	assert.ok(result.created.s?.id);
	assert.equal(fixture.sends.length, 1);
	assert.equal(fixture.messageCount(), 2);
	assert.equal(fixture.sqlite.prepare("SELECT status FROM outbound_jobs").get().status, "sent");
	assert.ok(logs.some((line) => line.includes("Submission job lookup failed after sending")));
});

test("a thread update failure after the provider accepted the mail still reports the submission as created", async (t) => {
	const fixture = await setup(t);
	const draft = await fixture.createDraft({ to: [{ email: "carol@external.test" }] });
	fixture.sqlite.prepare(
		"INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, provider_message_id, thread_id, read, created_at) VALUES ('parent-1', 'delegate', ?, 'inbound', 'carol@external.test', 'team@example.com', 'Parent', 'received', 'parent@example.test', 'parent-thread', 1, 1)",
	).run(TEAM);
	fixture.sqlite.prepare("UPDATE messages SET in_reply_to = 'parent@example.test', thread_id = NULL WHERE id = ?").run(draft.id);
	const logs = [];
	t.mock.method(console, "error", (...args) => logs.push(args.map(String).join(" ")));
	const ctx = { ...fixture.context(), db: brokenDb(fixture.db, { breakThreadUpdate: true }) };
	const response = await fixture.submit(draft.id, {}, ctx);
	const result = response.methodResponses[0][1];
	assert.deepEqual(result.notCreated, {});
	assert.equal(result.created.s?.threadId, "parent-thread");
	assert.equal(fixture.sends.length, 1);
	const sent = fixture.sqlite.prepare("SELECT status, thread_id FROM messages WHERE id <> ? AND status = 'sent'").get(draft.id);
	assert.deepEqual({ ...sent }, { status: "sent", thread_id: "parent-thread" });
	assert.ok(logs.some((line) => line.includes("Submission thread update failed after sending")));
});

test("a follow-up Email/set failure during onSuccessUpdateEmail still reports the submission as created", async (t) => {
	const fixture = await setup(t);
	const draft = await fixture.createDraft({ to: [{ email: "carol@external.test" }] });
	const logs = [];
	t.mock.method(console, "error", (...args) => logs.push(args.map(String).join(" ")));
	const ctx = { ...fixture.context(), db: brokenDb(fixture.db, { breakJobUpdate: true }) };
	const response = await fixture.call([["EmailSubmission/set", {
		create: { s: { emailId: draft.id, identityId: IDENTITY } },
		onSuccessUpdateEmail: { "#s": { [`mailboxIds/${DRAFTS}`]: false, [`mailboxIds/${SENT}`]: true, "keywords/$draft": null } },
	}, "submit"]], ctx);
	assert.ok(response.methodResponses[0][1].created.s?.id);
	assert.deepEqual(response.methodResponses[0][1].notCreated, {});
	assert.equal(response.methodResponses.length, 2);
	assert.equal(response.methodResponses[1][1].notUpdated[draft.id]?.type, "serverFail");
	assert.equal(fixture.sends.length, 1);
	assert.ok(logs.some((line) => line.includes("Submission Email update failed after sending")));
});
