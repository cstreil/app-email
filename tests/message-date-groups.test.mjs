import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { hostAliases } from "../../../tests/helpers/host-alias.mjs";

const temp = mkdtempSync(join(tmpdir(), "mailflare-date-groups-"));
after(() => rmSync(temp, { recursive: true, force: true }));

await build({
	entryPoints: ["extensions/plugin-app-email/src/system/components/messages/date-groups.ts"],
	outfile: join(temp, "groups.mjs"),
	bundle: true,
	format: "esm",
	platform: "node",
	alias: hostAliases(),
	logLevel: "silent",
});
const { groupMessageDate, groupMessagesByDate } = await import(pathToFileURL(join(temp, "groups.mjs")).href);

const NOW = "2026-12-30T12:00:00.000Z";
const ZONE = "Europe/Berlin";

test("date groups follow the person's time zone and local calendar days", () => {
	assert.equal(groupMessageDate("2026-12-30T10:00:00.000Z", NOW, ZONE), "today");
	// 23:30 UTC is already 00:30 on the next day in Berlin.
	assert.equal(groupMessageDate("2026-12-29T23:30:00.000Z", NOW, ZONE), "today");
	assert.equal(groupMessageDate("2026-12-29T23:30:00.000Z", NOW, "UTC"), "yesterday");
	assert.equal(groupMessageDate("2026-12-29T22:30:00.000Z", NOW, ZONE), "yesterday");
});

test("this week spans the previous seven local days, older is beyond that", () => {
	assert.equal(groupMessageDate("2026-12-24T12:00:00.000Z", NOW, ZONE), "week");
	assert.equal(groupMessageDate("2026-12-23T12:00:00.000Z", NOW, ZONE), "week");
	assert.equal(groupMessageDate("2026-12-22T12:00:00.000Z", NOW, ZONE), "older");
	assert.equal(groupMessageDate("2027-01-02T12:00:00.000Z", NOW, ZONE), "today", "future dates stay on today");
});

test("messages are grouped in order without empty groups", () => {
	const rows = [
		{ id: "a", createdAt: "2026-12-30T09:00:00.000Z" },
		{ id: "b", createdAt: "2026-12-29T18:00:00.000Z" },
		{ id: "c", createdAt: "2026-12-29T08:00:00.000Z" },
		{ id: "d", createdAt: "2026-12-26T08:00:00.000Z" },
		{ id: "e", createdAt: "2026-12-01T08:00:00.000Z" },
	];
	const groups = groupMessagesByDate(rows, { now: NOW, timeZone: ZONE });
	assert.deepEqual(groups.map((group) => [group.key, group.messages.map((row) => row.id)]), [
		["today", ["a"]],
		["yesterday", ["b", "c"]],
		["week", ["d"]],
		["older", ["e"]],
	]);
});
