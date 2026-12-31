import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const temp = mkdtempSync(join(root, "node_modules", "mailflare-rules-ui-"));
after(() => rmSync(temp, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `export * from "./src/components/settings/inbox-rules-ui.ts";
export { RULE_FIELDS, RULE_FIELD_OPERATORS } from "./src/lib/email/rule-definition.ts";`,
		resolveDir: root,
		sourcefile: "entry.ts",
		loader: "ts",
	},
	outfile: join(temp, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	alias: { "@": join(root, "src") },
	packages: "external",
	external: ["react", "lucide-react"],
	logLevel: "silent",
});
const ui = await import(pathToFileURL(join(temp, "entry.mjs")).href);
const en = JSON.parse(readFileSync(join(root, "src/lib/i18n/en.json"), "utf8"));
const de = JSON.parse(readFileSync(join(root, "public/locales/de.json"), "utf8"));
const translator = (dictionary) => (key, vars) => {
	let text = dictionary[key] ?? key;
	if (vars) text = text.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
	return text;
};
const t = translator(en);
const tDe = translator(de);
const folders = [
	{ id: "f2", name: "Archive", sortOrder: 1 },
	{ id: "f1", name: "Finances", sortOrder: 0 },
	{ id: "f3", name: "Tax", parentId: "f1", sortOrder: 0 },
];
const labels = [
	{ id: "l1", name: "Invoices", color: "#2563eb" },
	{ id: "l2", name: "Urgent", color: "#dc2626" },
];

test("a new rule from a message fills the sender and leaves the place empty", () => {
	const rule = ui.newRuleDefinition("mb", { sender: "a@example.net" });
	assert.equal(rule.mailboxId, "mb");
	assert.deepEqual(rule.conditions, [{ field: "sender", operator: "exact", value: "a@example.net" }]);
	assert.equal(rule.actions.place, null);
	assert.equal(rule.actions.forwardTo, null);
	assert.equal(rule.continueRules, false);
});

test("changing the field keeps only fitting operators and values", () => {
	const text = { field: "title", operator: "starts_with", value: "Rechnung" };
	assert.deepEqual(ui.changeConditionField(text, "sender"), { field: "sender", operator: "starts_with", value: "Rechnung" });
	assert.deepEqual(ui.changeConditionField(text, "attachment"), { field: "attachment", operator: "is", value: "" });
	const mailType = ui.changeConditionField(text, "mail_type");
	assert.deepEqual(mailType, { field: "mail_type", operator: "is", value: "bulk" });
	assert.deepEqual(ui.changeConditionField(text, "size"), { field: "size", operator: "greater", value: "" });
	assert.equal(ui.changeConditionOperator({ field: "attachment", operator: "is", value: "" }, "contains").operator, "is");
});

test("size values convert between KB and MB and show clean units", () => {
	assert.equal(ui.sizeValueFromInput("2", "mb"), "2048");
	assert.equal(ui.sizeValueFromInput("1.5", "mb"), "1536");
	assert.equal(ui.sizeValueFromInput("500", "kb"), "500");
	assert.equal(ui.sizeValueFromInput("0", "kb"), null);
	assert.equal(ui.sizeValueFromInput("abc", "kb"), null);
	assert.deepEqual(ui.sizeInputFromValue("2048"), { amount: "2", unit: "mb" });
	assert.deepEqual(ui.sizeInputFromValue("1536"), { amount: "1.5", unit: "mb" });
	assert.deepEqual(ui.sizeInputFromValue("500"), { amount: "500", unit: "kb" });
	assert.equal(ui.formatSizeNumber("2048", t), "2 MB");
	assert.equal(ui.formatSizeNumber("1536", t), "1.5 MB");
	assert.equal(ui.formatSizeNumber("1500", t), "1500 KB");
});

test("Spam and Trash clear every other action and stop later rules", () => {
	const rule = {
		...ui.newRuleDefinition("mb"),
		conditions: [{ field: "sender", operator: "contains", value: "shop" }],
		actions: { place: "folder:f1", labelIds: ["l1"], markRead: true, star: true, forwardTo: "x@example.net", keepCopy: true },
		continueRules: true,
	};
	const spam = ui.withPlace(rule, "spam");
	assert.deepEqual(spam.actions, { place: "spam", labelIds: [], markRead: false, star: false, forwardTo: null, keepCopy: false });
	assert.equal(spam.continueRules, false);
	const archive = ui.withPlace(spam, "archive");
	assert.equal(archive.actions.place, "archive");
	assert.equal(ui.withPlace(rule, "inbox").actions.place, null);
	// Forwarding clears a Spam or Trash place instead of keeping both.
	const spamForward = ui.withForward(spam, { forwardTo: "dest@example.net" });
	assert.equal(spamForward.actions.place, null);
	assert.equal(spamForward.actions.forwardTo, "dest@example.net");
	assert.equal(spamForward.actions.keepCopy, false);
	const trashForward = ui.withForward(ui.withPlace(rule, "trash"), { forwardTo: "dest@example.net" });
	assert.equal(trashForward.actions.place, null);
});

test("forward rules force a copy for mail type and drop other actions without a copy", () => {
	const base = { ...ui.newRuleDefinition("mb"), conditions: [{ field: "mail_type", operator: "is", value: "bulk" }] };
	const forward = ui.withForward(base, { forwardTo: "dest@example.net" });
	assert.equal(forward.actions.keepCopy, true);
	const plain = ui.withForward({ ...ui.newRuleDefinition("mb"), conditions: [{ field: "sender", operator: "contains", value: "x" }] }, { forwardTo: "dest@example.net" });
	assert.equal(plain.actions.keepCopy, false);
	const lateMailType = ui.ensureMailTypeKeepCopy({ ...plain, conditions: [...plain.conditions, { field: "mail_type", operator: "is", value: "bulk" }] });
	assert.equal(lateMailType.actions.keepCopy, true);
	const withActions = { ...plain, actions: { ...plain.actions, place: "archive", labelIds: ["l1"], markRead: true, star: true } };
	assert.deepEqual(ui.actionParts(withActions.actions, folders, labels, t), ["forward to dest@example.net"]);
	assert.deepEqual(ui.actionParts({ ...withActions.actions, keepCopy: true }, folders, labels, t), [
		"forward to dest@example.net and keep a copy",
		"move to Archive",
		"add label “Invoices”",
		"mark as read",
		"add a star",
	]);
	assert.equal(ui.withForward(withActions, { keepCopy: true }).actions.keepCopy, true);
	assert.equal(ui.withForward({ ...withActions, actions: { ...withActions.actions, keepCopy: true } }, { keepCopy: false }).actions.place, "archive");
});

test("validation catches empty values, missing actions, unsafe forwarding and limits", () => {
	const base = ui.newRuleDefinition("mb");
	const set = (condition, actions = { place: "archive" }) => ({ ...base, conditions: [{ field: "sender", operator: "contains", value: "x", ...condition }], actions: { ...ui.emptyRuleActions(), ...actions } });
	assert.deepEqual(ui.validateRuleDefinition(base), { ok: false, key: "rules.error.valueRequired" });
	assert.equal(ui.validateRuleDefinition(set({ value: "x".repeat(501) })).key, "rules.error.valueTooLong");
	assert.equal(ui.validateRuleDefinition(set({}, {})).key, "rules.error.actionRequired");
	assert.equal(ui.validateRuleDefinition(set({ field: "size", operator: "greater", value: "abc" })).key, "rules.sizeInvalid");
	const forwardContent = { ...set({ field: "content", operator: "contains", value: "hello" }, { forwardTo: "a@example.net", keepCopy: true }) };
	assert.equal(ui.validateRuleDefinition(forwardContent).key, "rules.error.forwardCondition");
	const forwardNoAddress = set({}, { forwardTo: "  " });
	assert.equal(ui.validateRuleDefinition(forwardNoAddress).key, "rules.error.forwardRequired");
	const forwardBad = set({}, { forwardTo: "not-an-address" });
	assert.equal(ui.validateRuleDefinition(forwardBad).key, "rules.error.forwardInvalid");
	const mailType = { ...set({ field: "mail_type", operator: "is", value: "bulk" }, { forwardTo: "a@example.net", keepCopy: false }) };
	assert.equal(ui.validateRuleDefinition(mailType).key, "rules.error.mailTypeKeepCopy");
	assert.equal(ui.validateRuleDefinition(set({}, { place: "archive" }), { isNew: true, ruleCount: 100 }).key, "rules.error.tooManyRules");
	const ok = ui.validateRuleDefinition(set({}, { place: "inbox", markRead: true, labelIds: ["l1"] }));
	assert.equal(ok.ok, true);
	assert.equal(ok.definition.actions.place, null);
	assert.equal(ok.definition.actions.markRead, true);
	// A stored regular expression may be kept unchanged, but not added or changed.
	const regex = set({ field: "sender", operator: "regex", value: "^shop@" }, { place: "archive" });
	assert.equal(ui.validateRuleDefinition(regex).key, "rules.error.valueInvalid");
	assert.equal(ui.validateRuleDefinition(regex, { originalConditions: [{ field: "sender", operator: "exact", value: "^shop@" }] }).key, "rules.error.valueInvalid");
	assert.equal(ui.validateRuleDefinition({ ...regex, conditions: [{ field: "sender", operator: "regex", value: "^other@" }] }, { originalConditions: [{ field: "sender", operator: "regex", value: "^shop@" }] }).key, "rules.error.valueInvalid");
	assert.equal(ui.validateRuleDefinition(regex, { originalConditions: [{ field: "sender", operator: "regex", value: "^shop@" }] }).ok, true);
	assert.equal(ui.isBlockRuleId("block-domain:mb:x@example.net"), true);
	assert.equal(ui.isBlockRuleId("block:mb:x@example.net"), true);
	assert.equal(ui.isBlockRuleId("rule123"), false);
});

test("a rule reads as a sentence with readable conditions and actions", () => {
	const rule = {
		...ui.newRuleDefinition("mb"),
		conditions: [{ field: "sender", operator: "not_contains", value: "noreply" }, { field: "size", operator: "greater", value: "2048" }],
		actions: { place: "folder:f3", labelIds: ["l1", "l2"], markRead: true, star: false, forwardTo: null, keepCopy: false },
	};
	assert.equal(ui.conditionText(rule.conditions[0], t), "the sender does not contain “noreply”");
	assert.equal(ui.conditionText(rule.conditions[0], tDe), "der Absender nicht „noreply“ enthält");
	assert.equal(ui.conditionText({ field: "attachment", operator: "is_not", value: "" }, t), "the message has no attachment");
	assert.equal(ui.conditionText({ field: "mail_type", operator: "is", value: "bulk" }, t), "the message is a newsletter or promotional mail");
	assert.equal(ui.conditionText(rule.conditions[1], t), "the size is larger than 2 MB");
	assert.equal(ui.conditionText(rule.conditions[1], tDe), "die Größe größer als 2 MB ist");
	assert.equal(ui.ruleSentence(rule, folders, labels, t), "When all of these match: the sender does not contain “noreply” and the size is larger than 2 MB, move to “Finances / Tax”, add labels “Invoices”, “Urgent” and mark as read.");
	assert.equal(ui.ruleSentence({ ...rule, conditions: [rule.conditions[0]], actions: { ...ui.emptyRuleActions(), star: true } }, folders, labels, t), "When the sender does not contain “noreply”, add a star.");
	assert.equal(ui.ruleSentence({ ...rule, match: "any", continueRules: true }, folders, labels, t), "When any of these match: the sender does not contain “noreply” or the size is larger than 2 MB, move to “Finances / Tax”, add labels “Invoices”, “Urgent”, mark as read and also check later rules.");
});

test("every condition field and operator has a complete clause in English and German", () => {
	const conditions = [];
	for (const field of ui.RULE_FIELDS) {
		for (const operator of ui.RULE_FIELD_OPERATORS[field]) conditions.push({ field, operator, value: field === "mail_type" ? "bulk" : field === "size" ? "2048" : "x" });
	}
	for (const field of ["email", "sender", "sender_name", "recipient", "title", "content"]) conditions.push({ field, operator: "regex", value: "^x$" });
	for (const condition of conditions) {
		for (const translate of [t, tDe]) {
			const text = ui.conditionText(condition, translate);
			assert.ok(text && !text.startsWith("rules.") && !text.includes("{"), `${condition.field}.${condition.operator} is missing a clause`);
		}
	}
});

test("sample text uses the structured actions when present", () => {
	assert.equal(ui.sampleActionText({ id: "m1", actions: { place: "archive", labelIds: [], markRead: true, star: false } }, folders, labels, t), "Move to Archive and mark as read");
	assert.equal(ui.sampleActionText({ id: "m2", what: "move to trash" }, folders, labels, t), "Move to trash");
});

test("folder picker lists the tree with depth and filters by path", () => {
	const all = ui.folderPickerItems(folders, "");
	assert.deepEqual(all.map((item) => [item.id, item.depth, item.path]), [["f1", 1, "Finances"], ["f3", 2, "Finances / Tax"], ["f2", 1, "Archive"]]);
	const found = ui.folderPickerItems(folders, "tax");
	assert.deepEqual(found.map((item) => item.id), ["f3"]);
	assert.equal(found[0].parentPath, "Finances");
});

test("order helpers move one step and drop onto a target", () => {
	const ids = ["a", "b", "c", "d"];
	assert.deepEqual(ui.moveRuleIds(ids, "b", -1), ["b", "a", "c", "d"]);
	assert.deepEqual(ui.moveRuleIds(ids, "d", 1), ids);
	assert.deepEqual(ui.moveRuleIds(ids, "a", -1), ids);
	assert.deepEqual(ui.dropRuleIds(ids, "a", "c"), ["b", "c", "a", "d"]);
	assert.deepEqual(ui.dropRuleIds(ids, "d", "b"), ["a", "d", "b", "c"]);
});

test("apply batches follow the cursor, keep undo tokens, cap samples and can stop", async () => {
	const requests = [];
	const sample = (id) => ({ id, from: "a@example.net", subject: "Hi", date: "2026-01-01T00:00:00Z", actions: { place: "archive", labelIds: [], markRead: false, star: false } });
	const result = await ui.runRuleApplyBatches({
		input: { mailboxId: "mb", scope: "inbox" },
		dryRun: false,
		runBatch: async (request) => {
			requests.push(request);
			if (!request.cursor) return { checked: 10, matched: 10, changed: 3, sample: Array.from({ length: 15 }, (_, i) => sample(`a${i}`)), undoToken: "t1", nextCursor: "c1", forwardsSkipped: true };
			return { checked: 5, matched: 5, changed: 2, sample: Array.from({ length: 15 }, (_, i) => sample(`b${i}`)), undoToken: "t2", nextCursor: null };
		},
	});
	assert.equal(result.stopped, false);
	assert.deepEqual(requests.map((item) => [item.cursor, item.dryRun]), [[undefined, false], ["c1", false]]);
	assert.equal(result.summary.checked, 15);
	assert.equal(result.summary.matched, 15);
	assert.equal(result.summary.changed, 5);
	assert.equal(result.summary.samples.length, 20);
	assert.deepEqual(result.summary.undoTokens, ["t1", "t2"]);
	assert.equal(result.summary.forwardsSkipped, true);
	const dry = await ui.runRuleApplyBatches({
		input: { mailboxId: "mb", ruleIds: ["r1"], scope: "all" },
		dryRun: true,
		runBatch: async () => ({ checked: 1, matched: 1, changed: 1, undoToken: "ignored", nextCursor: null }),
	});
	assert.deepEqual(dry.summary.undoTokens, []);
	let calls = 0;
	const stopped = await ui.runRuleApplyBatches({
		input: { mailboxId: "mb", scope: "inbox" },
		dryRun: false,
		shouldStop: () => calls >= 1,
		runBatch: async () => {
			calls += 1;
			return { checked: 1, matched: 1, changed: 1, undoToken: "t", nextCursor: "more" };
		},
	});
	assert.equal(stopped.stopped, true);
	assert.equal(stopped.summary.batches, 1);
	assert.equal(stopped.summary.undoTokens.length, 1);
});

test("undoing apply batches reports restored, skipped and failed tokens", async () => {
	const seen = [];
	const result = await ui.undoRuleApplyBatches(["t1", "t2", "t3"], async (token) => {
		seen.push(token);
		if (token === "t2") throw new Error("expired");
		return { restored: ["m1", "m2"], skipped: token === "t3" ? [{ id: "m3", reason: "not_found" }] : [] };
	});
	assert.deepEqual(seen, ["t1", "t2", "t3"]);
	assert.deepEqual(result, { restored: 4, skipped: 1, failed: 1, failedTokens: ["t2"] });
});

test("API error codes map to translated rule errors", () => {
	assert.equal(ui.ruleErrorInfo("too_many_rules").key, "rules.error.tooManyRules");
	assert.equal(ui.ruleErrorInfo("forward_condition_unsupported").key, "rules.error.forwardCondition");
	assert.equal(ui.ruleErrorInfo("mail_type_unsafe_action").key, "rules.error.mailTypeKeepCopy");
	assert.equal(ui.ruleErrorInfo("rules_schema_missing").key, "rules.error.migrationRequired");
	assert.equal(ui.ruleErrorInfo("folder_not_found").key, "rules.error.folderMissing");
	assert.equal(ui.ruleErrorInfo("order_conflict").key, "rules.error.orderConflict");
	assert.equal(ui.ruleErrorInfo("whatever").key, "rules.error.unknown");
});
