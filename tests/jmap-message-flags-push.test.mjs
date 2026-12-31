import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "../../../tests/helpers/real-db.mjs";

const mocks = {
	"@/lib/api/key-auth": `
		export async function authenticateApiRequest(env, request){ return request.headers.get("Authorization") === "Bearer good" ? { userId: "delegate", email: "delegate@example.com", user: { id: "delegate", email: "delegate@example.com", role: "user" }, scopes: ["jmap"], mailboxIds: null, keyId: "k" } : null }
		export function hasScope(scopes, scope){ return scopes.includes(scope) }
		export async function authenticateApiKeyValue(){ return null }`,
};
const { app, newDatabase } = await loadApp("jmap-flags-push", `
	export { handleJmapRequest } from "./extensions/plugin-app-email/src/jmap/handler.ts";
	export { processRequest } from "./extensions/plugin-app-email/src/jmap/processor.ts";
`, { mocks });
const migration = readFileSync(new URL("../migrations/sqlite/0004_message_flags.sql", import.meta.url), "utf8")
	.split("--> statement-breakpoint")
	.map((statement) => statement.trim())
	.filter(Boolean);

test("a flag change reaches the JMAP EventSource push", async (t) => {
	const { env, db, sqlite } = await newDatabase(t, `${sharedMailboxSeed("full_access")}
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, created_at) VALUES
			('m1', 'admin', 'mb-team', 'inbound', 'x@example.net', 'team@example.com', 'Hello', 'received', 1, 2);
	`);
	for (const statement of migration) sqlite.exec(statement);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const response = await app.handleJmapRequest(new Request("https://mail.example.com/jmap/eventsource?ping=10", {
		headers: { Authorization: "Bearer good" },
	}), env);
	assert.equal(response.status, 200);
	const reader = response.body.getReader();
	t.after(() => reader.cancel());
	const decoder = new TextDecoder();
	const first = decoder.decode((await reader.read()).value);
	assert.match(first, /^event: state\n/);
	const ctx = {
		env, db, accountId: "delegate", origin: "https://mail.example.com", createdIds: {}, memo: null,
		auth: { userId: "delegate", email: "delegate@example.com", user: { id: "delegate", email: "delegate@example.com", role: "user" }, scopes: ["jmap"], mailboxIds: null },
	};
	const updated = await app.processRequest(ctx, {
		using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
		methodCalls: [["Email/set", { update: { m1: { "keywords/$answered": true } } }, "c"]],
	});
	assert.deepEqual(updated.methodResponses[0][1].updated, { m1: null });
	t.mock.timers.tick(10_000);
	const changed = decoder.decode((await reader.read()).value);
	assert.match(changed, /^event: state\n/);
	assert.notEqual(changed, first);
});
