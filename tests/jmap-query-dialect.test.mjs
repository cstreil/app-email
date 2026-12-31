import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "../../../tests/helpers/real-db.mjs";

process.env.MAILFLARE_DB_DIALECT = "postgres";
const { app } = await loadApp("jmap-query-dialect", `
	export { emailQuery } from "./extensions/plugin-app-email/src/jmap/emails.ts";
	export { openExternalDatabase } from "./src/db/external.ts";
	export { resolveDatabaseConfig } from "./src/db/dialect.ts";
	export { applyPendingMigrations } from "./src/lib/migrations/service.ts";
`);

test("Email/query size filter and sort use PostgreSQL SQL, not the SQLite blob cast", async (t) => {
	const config = app.resolveDatabaseConfig({ DATABASE_URL: "pglite://memory" });
	const DB = app.openExternalDatabase(config, true);
	t.after(() => DB.sqlExecutor.close?.());
	const env = { DB };
	await app.applyPendingMigrations(DB);
	const run = (sql, ...params) => DB.prepare(sql).bind(...params).run();
	await run("INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)", "owner", "owner@example.test", "h", "Owner", "user", 1);
	await run("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?)", "d1", "owner", "example.test", "z1", "active", 1);
	await run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES (?, ?, ?, ?, ?, ?)", "mb1", "owner", "d1", "owner", "personal", 1);
	await run(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, text_body, html_body, created_at) VALUES
			('m_big', 'owner', 'mb1', 'inbound', 'a@x.test', 'owner@example.test', 'Big', 'received', 'äöüß', '<p>hi</p>', 2),
			('m_small', 'owner', 'mb1', 'inbound', 'a@x.test', 'owner@example.test', 'Small', 'received', 'abc', NULL, 3),
			('m_offset', 'owner', 'mb1', 'inbound', 'a@x.test', 'owner@example.test', 'Offset', 'received', 'ä', NULL, 4)
	`);
	await run("INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", "att1", "m_big", "f.bin", "application/octet-stream", 20, "attachment", "r2/att1", 1);
	const db = app.getDb(env);
	const ctx = {
		env, db, accountId: "owner", origin: "http://localhost", createdIds: {}, memo: undefined,
		auth: { userId: "owner", user: { id: "owner", email: "owner@example.test", role: "user" }, scopes: ["jmap"], mailboxIds: null },
	};
	const query = (args) => app.emailQuery(ctx, args);
	const bySizeAsc = await query({ sort: [{ property: "size", isAscending: true }] });
	assert.deepEqual(bySizeAsc.ids, ["m_offset", "m_small", "m_big"]);
	const bySizeDesc = await query({ sort: [{ property: "size", isAscending: false }] });
	assert.deepEqual(bySizeDesc.ids, ["m_big", "m_small", "m_offset"]);
	const min = await query({ filter: { minSize: 37 } });
	assert.deepEqual(min.ids, ["m_big"]);
	const max = await query({ filter: { maxSize: 37 } });
	assert.deepEqual(max.ids.sort(), ["m_offset", "m_small"]);
	const range = await query({ filter: { minSize: 37, maxSize: 38 } });
	assert.deepEqual(range.ids, ["m_big"]);
});
