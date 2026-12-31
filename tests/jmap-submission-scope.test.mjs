import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "../../../tests/helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("jmap-submission-scope", `
	export { processRequest } from "./extensions/plugin-app-email/src/jmap/processor.ts";
	export { resetStateCache } from "./extensions/plugin-app-email/src/jmap/state-cache.ts";
`, {
	mocks: {
		"@mailflare/plugin-sdk/host/lib/email/send": `export async function sendEmail(){ throw new Error("send not used"); }`,
	},
});

const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];

/** D1 refuses a statement with more than 100 bound parameters. */
function limitBoundParameters(database) {
	return new Proxy(database, {
		get(target, property, receiver) {
			if (property === "prepare") {
				return (sql) => {
					const statement = target.prepare(sql);
					const bind = statement.bind.bind(statement);
					statement.bind = (...values) => {
						if (values.length > 100) throw new Error("D1_ERROR: too many SQL variables");
						return bind(...values);
					};
					return statement;
				};
			}
			const value = Reflect.get(target, property, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

test("EmailSubmission/get and /query stay scoped to the key's mailboxes and batch more than 100 sends", async (t) => {
	const { env, sqlite } = await newDatabase(t, sharedMailboxSeed("full_access"));
	const insertMessage = sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, created_at) VALUES (?, 'delegate', ?, 'outbound', 'delegate@example.com', 'x@external.test', ?, 'sent', 1, ?)");
	const insertJob = sqlite.prepare("INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, created_at, updated_at) VALUES (?, 'delegate', ?, 'sent', ?, ?, ?)");
	const payload = (mailboxId, emailId, identity) => JSON.stringify({
		userId: "delegate", mailboxId, from: identity.split("~")[1],
		jmapSubmission: { emailId, identityId: identity, threadId: emailId },
	});
	for (let index = 0; index < 120; index += 1) {
		const id = `m${index}`;
		insertMessage.run(id, "mb-delegate", `Subject ${index}`, index + 1);
		insertJob.run(`j${index}`, id, payload("mb-delegate", id, "mb-delegate~delegate@example.com"), index + 1, index + 1);
	}
	insertMessage.run("m-team", "mb-team", "Other mailbox", 200);
	insertJob.run("j-team", "m-team", payload("mb-team", "m-team", "mb-team~team@example.com"), 200, 200);
	insertMessage.run("m-nomailbox", "mb-team", "No payload mailbox", 201);
	insertJob.run("j-nomailbox", "m-nomailbox", JSON.stringify({
		userId: "delegate", from: "team@example.com",
		jmapSubmission: { emailId: "m-nomailbox", identityId: "mb-team~team@example.com", threadId: "m-nomailbox" },
	}), 201, 201);

	const DB = limitBoundParameters(env.DB);
	const db = app.getDb({ DB });
	const user = { id: "delegate", email: "delegate@example.com", role: "user" };
	const ctx = {
		env: { ...env, DB }, db, accountId: "delegate", origin: "http://localhost", createdIds: {}, memo: undefined,
		auth: { keyId: "key", keyKind: "app", userId: "delegate", email: "delegate@example.com", user, scopes: ["jmap"], mailboxIds: ["mb-delegate"] },
	};
	const one = async (name, args) => {
		const response = await app.processRequest(ctx, { using: USING, methodCalls: [[name, args, "c"]] });
		assert.equal(response.methodResponses[0][0], name, JSON.stringify(response));
		return response.methodResponses[0][1];
	};

	const all = await one("EmailSubmission/get", {});
	assert.equal(all.list.length, 120);
	assert.deepEqual(all.notFound, []);
	assert.equal(all.list.some((item) => item.id === "j-team" || item.id === "j-nomailbox"), false);
	assert.equal(all.list.every((item) => item.identityId === "mb-delegate~delegate@example.com"), true);

	const queried = await one("EmailSubmission/query", {});
	assert.equal(queried.ids.length, 120);
	assert.equal(queried.ids.includes("j-team") || queried.ids.includes("j-nomailbox"), false);
	assert.deepEqual((await one("EmailSubmission/query", { filter: { identityIds: ["mb-team~team@example.com"] } })).ids, []);
	assert.deepEqual((await one("EmailSubmission/query", { filter: { emailIds: ["m-team"] } })).ids, []);
	const picked = await one("EmailSubmission/get", { ids: ["j0", "j119", "j-team"] });
	assert.deepEqual(picked.list.map((item) => item.id).sort(), ["j0", "j119"]);
	assert.deepEqual(picked.notFound, ["j-team"]);
});
