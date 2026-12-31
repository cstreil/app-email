import assert from "node:assert/strict";
import test from "node:test";
import { loadComponent } from "../../../tests/helpers/dom-component.mjs";

const { applyMembershipToList, clearMembershipForTests } = await loadComponent(
	"src/lib/messages/membership-store.ts",
);

test("an in: search keeps rows from another folder instead of filtering them by the open list", () => {
	clearMembershipForTests();
	const row = {
		id: "m1",
		mailboxId: "mb",
		direction: "inbound",
		status: "trash",
		folderId: null,
		snoozedUntil: null,
		starred: false,
		read: false,
		threadId: null,
		subject: null,
	};
	const scoped = applyMembershipToList({ messages: [row], total: 1 }, "direction=inbound&status=received&q=in%3Atrash&limit=25");
	assert.deepEqual(scoped.messages.map((message) => message.id), ["m1"]);
	assert.equal(scoped.total, 1);
	const inbox = applyMembershipToList({ messages: [row], total: 1 }, "direction=inbound&status=received&limit=25");
	assert.deepEqual(inbox.messages, []);
	assert.equal(inbox.total, 0);
	clearMembershipForTests();
});

test("a sidebar drop on a system folder ends the drag mode", async () => {
	globalThis.__ended = 0;
	globalThis.__performed = null;
	const { moveMessagesToSystemFolder } = await loadComponent(
		"extensions/plugin-app-email/src/system/components/dashboard-nav-utils.ts",
		{
			"@/lib/messages/actions/client": `export async function performMessageAction(input){ globalThis.__performed = input; }`,
			"./messages/mail-drag": `export function endMailDrag(){ globalThis.__ended += 1; }`,
		},
	);
	await moveMessagesToSystemFolder(["m1"], "archive");
	assert.equal(globalThis.__ended, 1);
	assert.deepEqual(globalThis.__performed, { action: "archive", messageIds: ["m1"] });
});

const icons = `
import React from "react";
const Icon = (props) => React.createElement("span", { "data-icon": props["data-icon"] || "" });
export const Archive = Icon, ArchiveRestore = Icon, FolderMove = Icon, Mail = Icon, MailOpen = Icon, MoreVertical = Icon;
export const ShieldAlert = Icon, ShieldCheck = Icon, Tag = Icon, Trash2 = Icon, Undo2 = Icon;
`;
const language = `export function useLanguage(){ return { t: (key, vars) => vars ? key + ":" + JSON.stringify(vars) : key }; }`;
const mailbox = `export function useSelectedMailbox(){ return { selectedMailbox: { id: "mb", permission: globalThis.__permission ?? "full_access" }, mailboxes: [{ id: "mb", permission: globalThis.__permission ?? "full_access" }] }; }`;
const designSystem = `
import React from "react";
export function Toolbar({ children, ...p }) { return React.createElement("div", p, children); }
export function ToolbarButton({ label, onClick, disabled }) { return React.createElement("button", { type: "button", "aria-label": label, onClick, disabled }, label); }
export function ToolbarDivider() { return React.createElement("hr"); }
export function DropdownMenu({ children }) { return React.createElement("div", null, children); }
export function DropdownMenuTrigger({ children }) { return React.createElement("div", { "data-menu-trigger": "" }, children); }
export function DropdownMenuContent({ children }) { return React.createElement("div", { "data-menu-content": "" }, children); }
export function DropdownMenuItem({ children, onSelect, disabled, destructive }) { return React.createElement("button", { type: "button", disabled, "data-destructive": destructive ? "true" : undefined, onClick: onSelect }, children); }
export function DropdownMenuSeparator() { return React.createElement("hr"); }
`;
const toolbarStubs = {
	"@/components/icons": icons,
	"@/components/language-provider": language,
	"@/components/mailbox-provider": mailbox,
	"@/design-system": designSystem,
};

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

async function mount(t, element) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => { await act(async () => root.unmount()); container.remove(); });
	await act(async () => { root.render(element); });
	return container;
}

const { BulkMessageToolbar } = await loadComponent(
	"extensions/plugin-app-email/src/system/components/messages/bulk-message-toolbar.tsx",
	toolbarStubs,
);

function menuButtonTexts(container) {
	return [...container.querySelectorAll("[data-menu-content] button")].map((button) => button.textContent);
}

test("phone bulk More menu in Trash offers Restore and Delete forever, not Delete or Move without handlers", async (t) => {
	globalThis.__permission = "full_access";
	globalThis.__actions = [];
	const container = await mount(t, createElement(BulkMessageToolbar, {
		selectedCount: 1,
		hasUnreadSelection: false,
		onAction: (action) => globalThis.__actions.push(action),
		onClearSelection() {},
		pending: false,
		folder: "trash",
		selectedIds: ["m1"],
	}));
	const texts = menuButtonTexts(container);
	assert.ok(texts.includes("common.restore"));
	assert.ok(texts.includes("common.deleteForever"));
	assert.equal(texts.includes("common.delete"), false, "a plain Delete in Trash would do nothing");
	assert.equal(texts.includes("common.moveTo"), false, "no Move to when no handler is given");
	assert.equal(texts.includes("navigation.labels"), false);
	const restore = [...container.querySelectorAll("[data-menu-content] button")].find((button) => button.textContent === "common.restore");
	await act(async () => { restore.click(); });
	const deleteForever = [...container.querySelectorAll("[data-menu-content] button")].find((button) => button.textContent === "common.deleteForever");
	await act(async () => { deleteForever.click(); });
	assert.deepEqual(globalThis.__actions, ["inbox", "delete"]);
});

test("phone bulk More menu in Spam offers Not spam, not Report spam, and uses the move and label handlers", async (t) => {
	globalThis.__permission = "full_access";
	globalThis.__actions = [];
	globalThis.__opened = [];
	const container = await mount(t, createElement(BulkMessageToolbar, {
		selectedCount: 1,
		hasUnreadSelection: false,
		onAction: (action) => globalThis.__actions.push(action),
		onClearSelection() {},
		pending: false,
		folder: "spam",
		selectedIds: ["m1"],
		onOpenMove: (ids) => globalThis.__opened.push(["move", ids]),
		onOpenLabels: (ids) => globalThis.__opened.push(["labels", ids]),
	}));
	const texts = menuButtonTexts(container);
	assert.ok(texts.includes("common.notSpam"));
	assert.equal(texts.includes("common.reportSpam"), false, "Report spam in Spam would do nothing");
	assert.ok(texts.includes("common.deleteForever"));
	assert.ok(texts.includes("common.moveTo…"));
	assert.ok(texts.includes("navigation.labels"));
	const notSpam = [...container.querySelectorAll("[data-menu-content] button")].find((button) => button.textContent === "common.notSpam");
	await act(async () => { notSpam.click(); });
	const move = [...container.querySelectorAll("[data-menu-content] button")].find((button) => button.textContent === "common.moveTo…");
	await act(async () => { move.click(); });
	assert.deepEqual(globalThis.__actions, ["inbox"]);
	assert.deepEqual(globalThis.__opened, [["move", ["m1"]]]);
});
