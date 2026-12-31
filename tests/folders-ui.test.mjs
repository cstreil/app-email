import assert from "node:assert/strict";
import test from "node:test";
import { loadComponent } from "../../../tests/helpers/dom-component.mjs";

const { folderNavCount, folderDeleteImpact, dropPosition, folderDropAllowed, reorderFolderOrder, dropHintText } = await loadComponent(
	"extensions/plugin-app-email/src/system/components/folders/folder-utils.ts",
);

const rows = [
	{ id: "a", name: "Finanzen", parentId: null, sortOrder: 0, mailboxId: "mb" },
	{ id: "b", name: "Steuer", parentId: "a", sortOrder: 1, mailboxId: "mb" },
	{ id: "c", name: "Bank", parentId: "a", sortOrder: 0, mailboxId: "mb" },
	{ id: "d", name: "Reisen", parentId: null, sortOrder: 1, mailboxId: "mb" },
];

test("closed folder shows the unread sum of its subtree, open folder its own", () => {
	const counts = { a: { unread: 1, total: 2 }, b: { unread: 2, total: 3 }, c: { unread: 3, total: 4 }, d: { unread: 9, total: 9 } };
	assert.equal(folderNavCount(rows, "a", counts, false), 6);
	assert.equal(folderNavCount(rows, "a", counts, true), 1);
	assert.equal(folderNavCount(rows, "d", counts, false), 9);
	assert.deepEqual(folderDeleteImpact(rows, "a", counts), { mails: 9, subfolders: 2 });
});

test("drop targets: message drags hit every folder, folder drags skip self and descendants", () => {
	assert.equal(dropPosition(10, { top: 0, height: 36 }), "before");
	assert.equal(dropPosition(18, { top: 0, height: 36 }), "inside");
	assert.equal(dropPosition(30, { top: 0, height: 36 }), "after");
	const messageDrag = { kind: "messages", messageIds: ["m1"] };
	assert.equal(folderDropAllowed(rows, messageDrag, "b"), true);
	const folderDrag = { kind: "folder", folderId: "a", mailboxId: "mb" };
	assert.equal(folderDropAllowed(rows, folderDrag, "a"), false);
	assert.equal(folderDropAllowed(rows, folderDrag, "b"), false);
	assert.equal(folderDropAllowed(rows, folderDrag, "d"), true);
	assert.equal(folderDropAllowed(rows, { kind: "folder", folderId: "x", mailboxId: "other" }, "d"), false);
	const t = (key) => key;
	assert.equal(dropHintText(messageDrag, { kind: "label", name: "Wichtig" }, t), "labels.dropLabel");
	assert.equal(dropHintText(messageDrag, { kind: "folder", name: "Steuer" }, t), "folders.dropMove");
	assert.equal(dropHintText(folderDrag, { kind: "folder", name: "Steuer" }, t, "inside"), "folders.dropMove");
	assert.equal(dropHintText(folderDrag, { kind: "folder", name: "Steuer" }, t, "before"), "folders.dropMoveHere");
	assert.deepEqual(reorderFolderOrder(rows, "d", null, "a", "before"), [{ id: "d", sortOrder: 0 }, { id: "a", sortOrder: 1 }]);
});

const icons = `
import React from "react";
const Icon = (props) => React.createElement("span", { "data-icon": props["data-icon"] || "" });
export const Archive = Icon, ArrowDown = Icon, ArrowUp = Icon, Check = Icon, ChevronRight = Icon, Edit02 = Icon, Folder = Icon, FolderPlus = Icon;
export const Inbox = Icon, MoreVerticalOutline = Icon, Palette = Icon, Plus = Icon, Search = Icon, ShieldAlert = Icon, Trash2 = Icon, X = Icon;
`;
const language = `export function useLanguage(){ return { t: (key, vars) => vars ? key + ":" + JSON.stringify(vars) : key }; }`;
const mailbox = `
export function useSelectedMailbox(){
	const selectedId = globalThis.__selectedMailboxId ?? "mb";
	const mailboxes = globalThis.__mailboxes ?? [{ id: "mb", permission: globalThis.__permission ?? "full_access" }];
	const selectedMailbox = mailboxes.find((mailbox) => mailbox.id === selectedId) ?? { id: selectedId, permission: globalThis.__permission ?? "full_access" };
	return { selectedMailbox, mailboxes };
}`;
const navHeader = `
import React from "react";
export function useSectionOpen(){
	const [open, setOpen] = React.useState(() => globalThis.__sectionOpen ?? true);
	return [open, () => setOpen((value) => !value)];
}
export function NavSectionHeader({ label, open, onToggle, children }) {
	return React.createElement("div", { "data-section": label, "data-open": String(open) },
		React.createElement("button", { type: "button", onClick: onToggle }, label),
		children);
}`;
const designSystem = `
import React from "react";
export function Button({ children, ...p }) { return React.createElement("button", { ...p }, children); }
export function Input({ containerClassName, ...p }) { return React.createElement("input", { ...p }); }
export function IconButton({ children, ...p }) { return React.createElement("button", { ...p }, children); }
export const Checkbox = React.forwardRef((props, ref) => React.createElement("input", { type: "checkbox", ref, ...props }));
export function Radio(props) { return React.createElement("input", { type: "radio", ...props }); }
export function Label({ children, ...p }) { return React.createElement("label", p, children); }
export function Select({ children, ...p }) { return React.createElement("select", p, children); }
export function Dialog({ open, children }) { return open ? React.createElement(React.Fragment, null, children) : null; }
export function DialogContent({ children }) { return React.createElement("div", { role: "dialog" }, children); }
export function DialogHeader({ children }) { return React.createElement("div", null, children); }
export function DialogTitle({ children }) { return React.createElement("h2", null, children); }
export function DialogDescription({ children }) { return React.createElement("p", null, children); }
export function DropdownMenu({ children }) { return React.createElement("div", null, children); }
export function DropdownMenuTrigger({ children }) { return children; }
export function DropdownMenuContent({ children }) { return React.createElement("div", null, children); }
export function DropdownMenuItem({ children, onSelect, disabled }) { return React.createElement("button", { type: "button", disabled, onClick: onSelect }, children); }
export function DropdownMenuSeparator() { return null; }
export function DropdownMenuSub({ children }) { return React.createElement("div", null, children); }
export function DropdownMenuSubContent({ children }) { return React.createElement("div", null, children); }
export function DropdownMenuSubTrigger({ children }) { return React.createElement("div", null, children); }
export function confirmDestructive() { return Promise.resolve(true); }
`;
const stubs = {
	"@/components/icons": icons,
	"@/components/language-provider": language,
	"@/components/mailbox-provider": mailbox,
	"@/components/nav-section-header": navHeader,
	"@/design-system": designSystem,
	"@/components/reorderable-list-utils": `export function readStorage(k, f){ return globalThis.__storage?.[k] ?? f; } export function writeStorage(k, v){ (globalThis.__storage ??= {})[k] = v; }`,
	"next/link": `import React from "react"; export default function Link({ href, children, ...p }) { return React.createElement("a", { href, ...p }, children); }`,
	"next/navigation": `export function usePathname(){ return globalThis.__pathname ?? "/inbox"; } export function useRouter(){ return { push: (href) => (globalThis.__pushed ??= []).push(href), replace: () => {} }; }`,
	"../../lib/folders/client": `export async function createFolder(mailboxId){ return { id: "new", mailboxId }; } export async function updateFolder(id, patch){ (globalThis.__folderUpdates ??= []).push([id, patch]); return {}; } export async function deleteFolder(id, mailTo){ globalThis.__deleted = [id, mailTo]; return { deleted: [id], moved: 0 }; } export async function fetchFolders(mailboxId){ globalThis.__fetchedFoldersMailbox = mailboxId; return globalThis.__folders ?? []; }`,
	"../../lib/labels/client": `
export async function createLabel(mailboxId, input){ (globalThis.__createdLabels ??= []).push([mailboxId, input]); return { id: "l-new", mailboxId, name: input.name, color: input.color, sortOrder: 9 }; }
export async function updateLabel(id, patch){ (globalThis.__labelUpdates ??= []).push([id, patch]); return { id, ...patch }; }
export async function deleteLabel(){}
export async function getLabelsForMessages(){ return globalThis.__appliedLabels ?? new Map(); }
export async function setMessageLabels(ids, change){ (globalThis.__labelCalls ??= []).push([ids, change]); }`,
	"../messages/mail-drag": `
export function useMailDrag(){ return globalThis.__drag ?? null; }
export function dragPayloadFrom(dt){ if (globalThis.__payload) return globalThis.__payload; const lid = dt?.getData?.("application/x-mailflare-label-id"); if (lid) return { kind: "label", labelId: lid }; const raw = dt?.getData?.("application/x-mailflare-message-ids"); if (raw) return { kind: "messages", messageIds: JSON.parse(raw).messageIds }; return null; }
export function endMailDrag(){ globalThis.__drag = null; globalThis.__dragEnded = (globalThis.__dragEnded ?? 0) + 1; }
export function setFolderDragData(dt, id){ dt?.setData?.("application/x-mailflare-folder-id", id); }
export function setLabelDragData(dt, id){ dt?.setData?.("application/x-mailflare-label-id", id); }
export function startMailDrag(state){ globalThis.__drag = state; }`,
	"../messages/use-mailbox-folders": `export function useMailboxLabels(mailboxId){ globalThis.__labelsMailbox = mailboxId; return globalThis.__labels ?? []; }`,
	"../messages/organize-actions": `export function folderErrorText(t, error){ return String(error); } export function labelErrorText(t, error){ return String(error); } export async function moveMessagesToFolder(){} export function focusMessageRow(){}`,
	"./delete-folder-dialog": `export function DeleteFolderDialog(){ return null; }`,
	"./move-folder-dialog": `export function MoveFolderDialog(){ return null; }`,
};

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const raf = (cb) => setTimeout(() => cb(Date.now()), 0);
globalThis.requestAnimationFrame = raf;
globalThis.cancelAnimationFrame = clearTimeout;
if (globalThis.window) {
	globalThis.window.requestAnimationFrame = raf;
	globalThis.window.cancelAnimationFrame = clearTimeout;
}

async function mount(t, element) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => { await act(async () => root.unmount()); container.remove(); });
	await act(async () => { root.render(element); });
	return container;
}

const key = (el, key, init = {}) => el.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));

function dragEvent(type, init = {}) {
	const dataTransfer = init.dataTransfer ?? {
		store: {},
		setData(name, value) { this.store[name] = value; },
		getData(name) { return this.store[name] ?? ""; },
		effectAllowed: "",
		dropEffect: "",
	};
	const event = new window.Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
	if (init.clientY !== undefined) Object.defineProperty(event, "clientY", { value: init.clientY });
	return event;
}

function rowRect(top = 0, height = 40) {
	return { top, height, bottom: top + height, left: 0, right: 200, width: 200, x: 0, y: top, toJSON() {} };
}

test("folder tree keys move, open, close and follow the tree", async (t) => {
	globalThis.__pushed = [];
	globalThis.__permission = "full_access";
	const { FolderTree } = await loadComponent("extensions/plugin-app-email/src/system/components/folders/folder-tree.tsx", stubs);
	const counts = { folders: {}, customFolders: { a: { unread: 1 }, b: { unread: 2 } }, mailboxes: [] };
	await mount(t, createElement(FolderTree, { mailboxId: "mb", folders: rows, counts, userId: "u" }));
	const item = (name) => [...document.querySelectorAll('[role="treeitem"]')].find((el) => el.getAttribute("aria-label") === name);
	await act(async () => { item("Finanzen").focus(); });
	await act(async () => { key(item("Finanzen"), "ArrowDown"); await new Promise((resolve) => setTimeout(resolve, 10)); });
	assert.equal(document.activeElement?.getAttribute("aria-label"), "Reisen");
	await act(async () => { key(item("Reisen"), "ArrowUp"); await new Promise((resolve) => setTimeout(resolve, 10)); });
	assert.equal(document.activeElement?.getAttribute("aria-label"), "Finanzen");
	assert.equal(item("Finanzen").getAttribute("aria-expanded"), "false");
	await act(async () => { key(item("Finanzen"), "ArrowRight"); });
	assert.equal(item("Finanzen").getAttribute("aria-expanded"), "true");
	await act(async () => { key(item("Finanzen"), "ArrowRight"); await new Promise((resolve) => setTimeout(resolve, 10)); });
	assert.equal(document.activeElement?.getAttribute("aria-label"), "Bank");
	await act(async () => { key(item("Bank"), "ArrowLeft"); await new Promise((resolve) => setTimeout(resolve, 10)); });
	assert.equal(document.activeElement?.getAttribute("aria-label"), "Finanzen");
	await act(async () => { key(item("Finanzen"), "ArrowLeft"); });
	assert.equal(item("Finanzen").getAttribute("aria-expanded"), "false");
	await act(async () => { key(item("Reisen"), "Home"); await new Promise((resolve) => setTimeout(resolve, 10)); });
	assert.equal(document.activeElement?.getAttribute("aria-label"), "Finanzen");
	await act(async () => { key(item("Finanzen"), "End"); await new Promise((resolve) => setTimeout(resolve, 10)); });
	assert.equal(document.activeElement?.getAttribute("aria-label"), "Reisen");
	await act(async () => { key(item("Reisen"), "Enter"); });
	assert.deepEqual(globalThis.__pushed, ["/folders/d"]);
	await act(async () => { key(item("Reisen"), " "); });
	assert.deepEqual(globalThis.__pushed, ["/folders/d", "/folders/d"]);
});

test("clicking a folder menu item does not open the folder page", async (t) => {
	globalThis.__pushed = [];
	globalThis.__permission = "full_access";
	const { FolderTree } = await loadComponent("extensions/plugin-app-email/src/system/components/folders/folder-tree.tsx", stubs);
	const counts = { folders: {}, customFolders: {}, mailboxes: [] };
	await mount(t, createElement(FolderTree, { mailboxId: "mb", folders: rows, counts, userId: "u" }));
	const editItem = [...document.querySelectorAll("button")].find((button) => button.textContent === "navigation.editFolder");
	assert.ok(editItem, "rename menu item renders");
	await act(async () => { editItem.click(); });
	assert.deepEqual(globalThis.__pushed, []);
});

test("folder deletion dialog reports mail and subfolders and moves to the chosen place", async (t) => {
	globalThis.__deleted = null;
	let deletedResult = null;
	const { DeleteFolderDialog } = await loadComponent("extensions/plugin-app-email/src/system/components/folders/delete-folder-dialog.tsx", stubs);
	const folderRows = [{ id: "root", name: "Finanzen", parentId: null }, { id: "child", name: "Steuer", parentId: "root" }];
	const counts = { root: { total: 1, unread: 0 }, child: { total: 2, unread: 1 } };
	await mount(t, createElement(DeleteFolderDialog, {
		open: true,
		onOpenChange() {},
		folder: { id: "root", name: "Finanzen" },
		folders: folderRows,
		counts,
		onDeleted(result) { deletedResult = result; },
	}));
	const dialog = document.querySelector('[role="dialog"]');
	assert.match(dialog.textContent, /folders\.deleteSummary:.*"mails":3.*"folders":1/);
	const radios = [...dialog.querySelectorAll('input[type="radio"]')];
	assert.equal(radios[0].checked, true);
	assert.equal(radios[1].checked, false);
	await act(async () => { radios[1].click(); });
	assert.equal(radios[1].checked, true);
	const deleteButton = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "common.delete");
	await act(async () => { deleteButton.click(); await new Promise((resolve) => setTimeout(resolve, 5)); });
	assert.deepEqual(globalThis.__deleted, ["root", "trash"]);
	assert.deepEqual(deletedResult, { deleted: ["root"], moved: 0 });
});

test("label dialog shows a mixed state for several mails and applies to all of them", async (t) => {
	globalThis.__labels = [{ id: "l1", mailboxId: "mb", name: "Wichtig", color: "#db2777", sortOrder: 0 }];
	globalThis.__appliedLabels = new Map([["m1", [{ id: "l1", name: "Wichtig", color: "#db2777" }]], ["m2", []]]);
	globalThis.__labelCalls = [];
	const { MessageLabelsDialog } = await loadComponent("extensions/plugin-app-email/src/system/components/labels/message-labels-dialog.tsx", stubs);
	await mount(t, createElement(MessageLabelsDialog, { open: true, onOpenChange() {}, messageIds: ["m1", "m2"] }));
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
	const checkbox = document.querySelector('input[type="checkbox"]');
	assert.ok(checkbox, "label checkbox renders");
	assert.equal(checkbox.getAttribute("aria-checked"), "mixed");
	assert.equal(checkbox.indeterminate, true);
	await act(async () => { checkbox.click(); await new Promise((resolve) => setTimeout(resolve, 10)); });
	assert.deepEqual(globalThis.__labelCalls, [[["m1", "m2"], { add: ["l1"] }]]);
	assert.equal(checkbox.getAttribute("aria-checked"), "true");
	assert.equal(checkbox.indeterminate, false);
	await act(async () => { checkbox.click(); await new Promise((resolve) => setTimeout(resolve, 10)); });
	assert.deepEqual(globalThis.__labelCalls[1], [["m1", "m2"], { remove: ["l1"] }]);
	assert.equal(checkbox.getAttribute("aria-checked"), "false");
});

test("folders and labels keep their headers while collapsed and create opens the section", async (t) => {
	globalThis.__sectionOpen = false;
	globalThis.__permission = "full_access";
	const { FolderTree } = await loadComponent("extensions/plugin-app-email/src/system/components/folders/folder-tree.tsx", stubs);
	const counts = { folders: {}, customFolders: {}, mailboxes: [] };
	const folderContainer = await mount(t, createElement(FolderTree, { mailboxId: "mb", folders: rows, counts, userId: "u" }));
	const folderHeader = folderContainer.querySelector('[data-section="navigation.folders"]');
	assert.ok(folderHeader, "folders header renders while closed");
	assert.equal(folderContainer.querySelectorAll('[role="treeitem"]').length, 0);
	await act(async () => { folderContainer.querySelector('button[aria-label="navigation.createFolder"]').click(); });
	assert.equal(folderContainer.querySelector('[data-section="navigation.folders"]').getAttribute("data-open"), "true");
	assert.ok(folderContainer.querySelector('input[aria-label="navigation.folderName"]'), "creating opens the section");

	globalThis.__sectionOpen = false;
	globalThis.__labels = [{ id: "l1", mailboxId: "mb", name: "Wichtig", color: "#db2777", sortOrder: 0 }];
	const { LabelsList } = await loadComponent("extensions/plugin-app-email/src/system/components/labels/labels-list.tsx", stubs);
	const labelContainer = await mount(t, createElement(LabelsList, { mailboxId: "mb", labels: globalThis.__labels, counts: { ...counts, labels: {} } }));
	const labelHeader = labelContainer.querySelector('[data-section="navigation.labels"]');
	assert.ok(labelHeader, "labels header renders while closed");
	assert.equal(labelContainer.querySelectorAll('[role="listitem"]').length, 0);
	await act(async () => { labelContainer.querySelector('button[aria-label="navigation.createLabel"]').click(); });
	assert.equal(labelContainer.querySelector('[data-section="navigation.labels"]').getAttribute("data-open"), "true");
	assert.ok(labelContainer.querySelector('input[aria-label="navigation.labelName"]'));
	globalThis.__sectionOpen = true;
});

test("keys pressed inside folder and label menus do not navigate or move the tree", async (t) => {
	globalThis.__pushed = [];
	globalThis.__permission = "full_access";
	globalThis.__sectionOpen = true;
	globalThis.__drag = null;
	const { FolderTree } = await loadComponent("extensions/plugin-app-email/src/system/components/folders/folder-tree.tsx", stubs);
	const folderContainer = await mount(t, createElement(FolderTree, {
		mailboxId: "mb",
		folders: rows,
		counts: { folders: {}, customFolders: {}, mailboxes: [] },
		userId: "u",
	}));
	const folderOptions = folderContainer.querySelector('button[aria-label="navigation.folderOptions: Finanzen"]');
	assert.ok(folderOptions);
	folderOptions.focus();
	await act(async () => {
		key(folderOptions, "Enter");
		key(folderOptions, "ArrowDown");
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	assert.deepEqual(globalThis.__pushed, [], "menu button keys do not open the folder");
	assert.equal(document.activeElement, folderOptions, "ArrowDown inside the menu stays in the menu");
	const editFolder = [...folderContainer.querySelectorAll("button")].find((button) => button.textContent === "navigation.editFolder");
	assert.ok(editFolder);
	await act(async () => { key(editFolder, "Enter"); });
	assert.deepEqual(globalThis.__pushed, [], "menu item keys do not open the folder");

	globalThis.__pushed = [];
	globalThis.__labels = [
		{ id: "l1", mailboxId: "mb", name: "Wichtig", color: "#db2777", sortOrder: 0 },
		{ id: "l2", mailboxId: "mb", name: "Rechnung", color: "#ea580c", sortOrder: 1 },
	];
	const { LabelsList } = await loadComponent("extensions/plugin-app-email/src/system/components/labels/labels-list.tsx", stubs);
	const labelContainer = await mount(t, createElement(LabelsList, {
		mailboxId: "mb",
		labels: globalThis.__labels,
		counts: { folders: {}, customFolders: {}, labels: {}, mailboxes: [] },
	}));
	const labelOptions = labelContainer.querySelector('button[aria-label="navigation.labelOptions: Wichtig"]');
	assert.ok(labelOptions);
	await act(async () => { key(labelOptions, "Enter"); });
	assert.deepEqual(globalThis.__pushed, [], "label menu keys do not open the label");
	const editLabel = [...labelContainer.querySelectorAll("button")].find((button) => button.textContent === "navigation.editLabel");
	await act(async () => { key(editLabel, "Enter"); });
	assert.deepEqual(globalThis.__pushed, [], "label menu item keys do not open the label");
});

test("labels reorder from the menu and by drag, while a dropped mail only adds the label", async (t) => {
	globalThis.__pushed = [];
	globalThis.__permission = "full_access";
	globalThis.__sectionOpen = true;
	globalThis.__drag = null;
	globalThis.__payload = null;
	globalThis.__labelUpdates = [];
	globalThis.__labelCalls = [];
	globalThis.__dragEnded = 0;
	globalThis.__labels = [
		{ id: "l1", mailboxId: "mb", name: "Alpha", color: "#2563eb", sortOrder: 0 },
		{ id: "l2", mailboxId: "mb", name: "Beta", color: "#16a34a", sortOrder: 1 },
		{ id: "l3", mailboxId: "mb", name: "Gamma", color: "#dc2626", sortOrder: 2 },
	];
	const { LabelsList } = await loadComponent("extensions/plugin-app-email/src/system/components/labels/labels-list.tsx", stubs);
	const counts = { folders: {}, customFolders: {}, labels: {}, mailboxes: [] };
	const container = await mount(t, createElement(LabelsList, { mailboxId: "mb", labels: globalThis.__labels, counts }));
	const rowItems = () => [...container.querySelectorAll('[role="listitem"]')];
	assert.deepEqual(rowItems().map((row) => row.querySelector("a").textContent), ["Alpha", "Beta", "Gamma"]);
	const moveDown = [...container.querySelectorAll("button")].find((button) => button.textContent === "labels.moveDown");
	assert.ok(moveDown);
	await act(async () => {
		moveDown.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	assert.deepEqual(globalThis.__labelUpdates, [["l2", { sortOrder: 0 }], ["l1", { sortOrder: 1 }]]);

	globalThis.__labelUpdates = [];
	const rowList = rowItems();
	rowList[2].getBoundingClientRect = () => rowRect(0, 40);
	const dragData = {
		store: {},
		setData(name, value) { this.store[name] = value; },
		getData(name) { return this.store[name] ?? ""; },
		effectAllowed: "",
		dropEffect: "",
	};
	await act(async () => {
		rowList[0].dispatchEvent(dragEvent("dragstart", { dataTransfer: dragData }));
		rowList[2].dispatchEvent(dragEvent("dragover", { clientY: 35, dataTransfer: dragData }));
		rowList[2].dispatchEvent(dragEvent("drop", { clientY: 35, dataTransfer: dragData }));
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	assert.deepEqual(globalThis.__labelUpdates, [["l2", { sortOrder: 0 }], ["l3", { sortOrder: 1 }], ["l1", { sortOrder: 2 }]], "dragging a label reorders labels");
	assert.deepEqual(globalThis.__labelCalls, [], "reordering a label does not add labels to mail");

	globalThis.__labelUpdates = [];
	globalThis.__labelCalls = [];
	globalThis.__payload = { kind: "messages", messageIds: ["m1", "m2"] };
	await act(async () => {
		rowItems()[1].dispatchEvent(dragEvent("drop", { clientY: 10 }));
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	assert.deepEqual(globalThis.__labelCalls, [[["m1", "m2"], { add: ["l2"] }]], "a mail dropped on a label gets the label");
	assert.deepEqual(globalThis.__labelUpdates, [], "dropping mail on a label does not reorder labels");
	globalThis.__payload = null;
});

test("label dialog uses the message mailbox, shows real option ids and hides create without manage access", async (t) => {
	globalThis.__labels = [
		{ id: "l1", mailboxId: "mb2", name: "Wichtig", color: "#db2777", sortOrder: 0 },
		{ id: "l2", mailboxId: "mb2", name: "Rechnung", color: "#ea580c", sortOrder: 1 },
	];
	globalThis.__appliedLabels = new Map([["m1", []]]);
	globalThis.__selectedMailboxId = "mb";
	globalThis.__mailboxes = [
		{ id: "mb", permission: "full_access" },
		{ id: "mb2", permission: "send_on_behalf" },
	];
	globalThis.__labelsMailbox = null;
	globalThis.__createdLabels = [];
	const { MessageLabelsDialog } = await loadComponent("extensions/plugin-app-email/src/system/components/labels/message-labels-dialog.tsx", stubs);
	await mount(t, createElement(MessageLabelsDialog, { open: true, onOpenChange() {}, messageIds: ["m1"], mailboxId: "mb2" }));
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
	assert.equal(globalThis.__labelsMailbox, "mb2");
	const input = document.querySelector('input[role="combobox"]');
	const activeId = input.getAttribute("aria-activedescendant");
	assert.ok(activeId, "combobox names the active option");
	const activeOption = document.getElementById(activeId);
	assert.ok(activeOption, "active option id exists in the dialog");
	assert.equal(activeOption.getAttribute("role"), "option");
	await act(async () => {
		input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
		await new Promise((resolve) => setTimeout(resolve, 5));
	});
	const nextId = input.getAttribute("aria-activedescendant");
	assert.notEqual(nextId, activeId);
	assert.ok(document.getElementById(nextId), "arrow key moves the active option to an existing row");
	const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
	await act(async () => {
		setter.call(input, "Neu");
		input.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
	assert.equal(document.querySelector('button[role="option"]'), null, "send_on_behalf cannot create labels");
	assert.deepEqual(globalThis.__createdLabels, []);
});

test("label dialog creates a new label in the message's mailbox when allowed", async (t) => {
	globalThis.__labels = [];
	globalThis.__appliedLabels = new Map([["m1", []]]);
	globalThis.__selectedMailboxId = "mb";
	globalThis.__mailboxes = [
		{ id: "mb", permission: "read_only" },
		{ id: "mb2", permission: "full_access" },
	];
	globalThis.__labelsMailbox = null;
	globalThis.__createdLabels = [];
	globalThis.__labelCalls = [];
	const { MessageLabelsDialog } = await loadComponent("extensions/plugin-app-email/src/system/components/labels/message-labels-dialog.tsx", stubs);
	await mount(t, createElement(MessageLabelsDialog, { open: true, onOpenChange() {}, messageIds: ["m1"], mailboxId: "mb2" }));
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
	const input = document.querySelector('input[role="combobox"]');
	const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
	await act(async () => {
		setter.call(input, "Neu");
		input.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
	const createButton = document.querySelector('button[role="option"]');
	assert.ok(createButton, "full access offers create");
	await act(async () => {
		createButton.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	assert.deepEqual(globalThis.__createdLabels, [["mb2", { name: "Neu", color: "#2563eb" }]]);
});

test("move dialogs use the message mailbox and point aria-activedescendant at real options", async (t) => {
	globalThis.__folders = [{ id: "f1", mailboxId: "mb2", name: "Finanzen", color: "#2563eb", parentId: null, sortOrder: 0 }];
	globalThis.__fetchedFoldersMailbox = null;
	globalThis.__selectedMailboxId = "mb";
	const { MoveToFolderDialog } = await loadComponent("extensions/plugin-app-email/src/system/components/messages/move-to-folder-dialog.tsx", stubs);
	await mount(t, createElement(MoveToFolderDialog, { open: true, onOpenChange() {}, messageIds: ["m1"], mailboxId: "mb2" }));
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
	assert.equal(globalThis.__fetchedFoldersMailbox, "mb2");
	const moveInput = document.querySelector('input[role="combobox"]');
	const moveActiveId = moveInput.getAttribute("aria-activedescendant");
	assert.ok(moveActiveId);
	assert.equal(document.getElementById(moveActiveId)?.getAttribute("role"), "option");

	const { MoveFolderDialog } = await loadComponent("extensions/plugin-app-email/src/system/components/folders/move-folder-dialog.tsx", stubs);
	await mount(t, createElement(MoveFolderDialog, {
		open: true,
		onOpenChange() {},
		folder: { id: "b", name: "Steuer" },
		folders: rows,
		onMove() {},
	}));
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
	const folderInput = document.querySelector('input[role="combobox"]');
	const folderActiveId = folderInput.getAttribute("aria-activedescendant");
	assert.ok(folderActiveId, "move folder dialog names the active option");
	assert.equal(document.getElementById(folderActiveId)?.getAttribute("role"), "option");
});

test("right-to-left trees swap ArrowLeft and ArrowRight", async (t) => {
	globalThis.__permission = "full_access";
	globalThis.__sectionOpen = true;
	document.documentElement.dir = "rtl";
	t.after(() => { document.documentElement.dir = ""; });
	const { FolderTree } = await loadComponent("extensions/plugin-app-email/src/system/components/folders/folder-tree.tsx", stubs);
	await mount(t, createElement(FolderTree, {
		mailboxId: "mb",
		folders: rows,
		counts: { folders: {}, customFolders: {}, mailboxes: [] },
		userId: "u",
	}));
	const item = (name) => [...document.querySelectorAll('[role="treeitem"]')].find((element) => element.getAttribute("aria-label") === name);
	await act(async () => { item("Finanzen").focus(); });
	await act(async () => { key(item("Finanzen"), "ArrowLeft"); });
	assert.equal(item("Finanzen").getAttribute("aria-expanded"), "true", "ArrowLeft expands in RTL");
	await act(async () => { key(item("Finanzen"), "ArrowRight"); });
	assert.equal(item("Finanzen").getAttribute("aria-expanded"), "false", "ArrowRight collapses in RTL");
	await act(async () => { key(item("Finanzen"), "ArrowLeft"); await new Promise((resolve) => setTimeout(resolve, 10)); });
	await act(async () => { key(item("Finanzen"), "ArrowLeft"); await new Promise((resolve) => setTimeout(resolve, 10)); });
	assert.equal(document.activeElement?.getAttribute("aria-label"), "Bank", "ArrowLeft moves to a child in RTL");
	await act(async () => { key(item("Bank"), "ArrowRight"); await new Promise((resolve) => setTimeout(resolve, 10)); });
	assert.equal(document.activeElement?.getAttribute("aria-label"), "Finanzen", "ArrowRight moves to the parent in RTL");
});

test("folder and label errors use translated messages by code", async () => {
	const { folderErrorText, labelErrorText } = await loadComponent("extensions/plugin-app-email/src/system/components/messages/organize-actions.ts", {
		"@/lib/messages/actions/client": `export async function performMessageAction(){}`,
		"@/lib/folders/tree": `export function folderPathText(){ return ""; }`,
		"../../lib/labels/client": `export async function setMessageLabels(){}`,
	});
	const t = (key) => key;
	const folderError = Object.assign(new Error("A folder with that name already exists here"), { code: "name_taken" });
	const labelError = Object.assign(new Error("That label keyword is already in use"), { code: "keyword_taken" });
	assert.equal(folderErrorText(t, folderError), "folders.error.nameTaken");
	assert.equal(folderErrorText(t, Object.assign(new Error("x"), { code: "loop" })), "folders.error.loop");
	assert.equal(folderErrorText(t, Object.assign(new Error("x"), { code: "not_found" })), "folders.error.notFound");
	assert.equal(labelErrorText(t, labelError), "labels.error.keywordTaken");
	assert.equal(labelErrorText(t, Object.assign(new Error("x"), { code: "name_taken" })), "labels.error.nameTaken");
	assert.equal(labelErrorText(t, Object.assign(new Error("x"), { code: "too_many" })), "labels.error.tooMany");
	assert.equal(folderErrorText(t, new Error("Server exploded")), "Server exploded");
	assert.equal(folderErrorText(t, null), "navigation.updateFolderFailed");
});
