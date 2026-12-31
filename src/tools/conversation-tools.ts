import type { ToolEntry } from "@mailflare/plugin-sdk";
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@mailflare/plugin-sdk/host/db";
import { folders, labels, messages } from "@mailflare/plugin-sdk/host/db/schema";
import { createInboxRule } from "@mailflare/plugin-sdk/host/lib/agent/change-tools";
import { cancelScheduledSend, getScheduledTime } from "@mailflare/plugin-sdk/host/lib/email/scheduled";
import { applyMessageActionForUser, MessageActionError } from "@mailflare/plugin-sdk/host/lib/messages/actions/service";
import { getMailboxAccessLevel } from "@mailflare/plugin-sdk/host/lib/mailboxes/access";
import { addConversationNote, conversationForUser, CONVERSATION_NOTE_MAX_LENGTH, deleteConversationNote, listConversationNotes, updateConversationNote } from "@mailflare/plugin-sdk/host/lib/notes/service";
import { ToolFailure } from "@mailflare/plugin-sdk/host/lib/tools/errors";
import type { ToolRunContext } from "@mailflare/plugin-sdk/host/lib/tools/types";

/** MCP-only tools on a conversation and mailbox filing: scheduled sends, notes, labels and rules. */

const message = z.object({ messageId: z.string() });
const noteHtml = z.string().trim().min(1).max(CONVERSATION_NOTE_MAX_LENGTH);
const id = z.string().min(1).max(160);
const emailIds = z.array(id).min(1).max(20);

/** The conversation of `messageId` when it is in the context's mailbox and the key's user may read it. */
async function noteConversation(context: ToolRunContext, messageId: string) {
	const db = getDb(context.env);
	const conversation = await conversationForUser(db, context.user, messageId);
	if (conversation?.mailboxId !== context.mailboxId) throw new ToolFailure("Email not found");
	return { db, conversation };
}

async function moveOrLabel(context: ToolRunContext, input: { action: "folder" | "label"; messageIds: string[]; folderId?: string; add?: string[]; remove?: string[] }) {
	const db = getDb(context.env);
	const access = await getMailboxAccessLevel(db, context.user, context.mailboxId);
	if (input.action === "folder") {
		if (!access?.canManage) throw new ToolFailure("Permission denied");
		const [folder] = await db.select({ id: folders.id }).from(folders).where(and(eq(folders.id, input.folderId ?? ""), eq(folders.mailboxId, context.mailboxId))).limit(1);
		if (!folder) throw new ToolFailure("Folder not found");
	} else if (!access?.canSendOnBehalf) {
		throw new ToolFailure("Permission denied");
	}
	const labelIds = [...new Set([...(input.add ?? []), ...(input.remove ?? [])])];
	if (input.action === "label") {
		if ((input.add?.length ?? 0) === 0 && (input.remove?.length ?? 0) === 0) throw new ToolFailure("Choose a label to add or remove");
		const found = labelIds.length > 0
			? await db.select({ id: labels.id }).from(labels).where(and(eq(labels.mailboxId, context.mailboxId), inArray(labels.id, labelIds)))
			: [];
		if (found.length !== labelIds.length) throw new ToolFailure("Label not found");
	}
	try {
		const result = await applyMessageActionForUser(context.env, context.user, {
			action: input.action,
			messageIds: input.messageIds,
			...(input.folderId ? { folderId: input.folderId } : {}),
			...(input.add ? { add: input.add } : {}),
			...(input.remove ? { remove: input.remove } : {}),
		});
		if (result.skipped.length > 0 && result.applied.length === 0) throw new ToolFailure("Message not found or permission denied");
		return result;
	} catch (error) {
		if (error instanceof MessageActionError) throw new ToolFailure(error.message);
		throw error;
	}
}

const hints = (readOnly: boolean, destructive = false) => ({ readOnly, destructive, openWorld: false });

export const conversationTools: ToolEntry[] = [
	{
		name: "get_scheduled_send",
		description: "Get when a scheduled email (from the scheduled folder) will be sent.",
		inputSchema: message,
		assistant: false,
		mcp: { scope: "mcp:read", mailbox: true, quiet: true },
		run: async (context: ToolRunContext, { messageId }: { messageId: string }) => {
			const db = getDb(context.env);
			const [row] = await db.select({ mailboxId: messages.mailboxId, status: messages.status }).from(messages).where(eq(messages.id, messageId)).limit(1);
			const scheduledAt = row?.mailboxId === context.mailboxId && row.status === "queued" ? await getScheduledTime(db, messageId) : null;
			if (!scheduledAt) throw new ToolFailure("Scheduled email not found");
			return { messageId, scheduledAt: scheduledAt.toISOString() };
		},
	},
	{
		name: "cancel_scheduled_send",
		description: "Cancel a scheduled email before it is sent. It returns to Drafts and is not sent.",
		inputSchema: message,
		assistant: false,
		mcp: { scope: "mcp:draft", mailbox: true, quiet: true },
		run: async (context: ToolRunContext, { messageId }: { messageId: string }) => {
			const db = getDb(context.env);
			const [row] = await db.select({ mailboxId: messages.mailboxId, status: messages.status, userId: messages.userId }).from(messages).where(eq(messages.id, messageId)).limit(1);
			if (row?.mailboxId !== context.mailboxId || row.status !== "queued") throw new ToolFailure("Scheduled email not found");
			// Cancelling a send needs a sending right on the mailbox, as in the web route; read access is not enough.
			const access = await getMailboxAccessLevel(db, context.user, context.mailboxId);
			if (!access?.canSendAs && !access?.canSendOnBehalf) throw new ToolFailure("Permission denied");
			if (!(await cancelScheduledSend(db, messageId))) throw new ToolFailure("This email is already being sent");
			// The draft goes back to its author alone; a colleague who cancelled it gets no id they cannot open.
			return { messageId, status: "cancelled", ...(row.userId === context.user.id ? { draftId: messageId } : {}) };
		},
	},
	{
		name: "list_conversation_notes",
		description: "List the notes on the conversation containing an email, oldest first. Notes are written by people who can read the mailbox; they are never sent.",
		inputSchema: message,
		assistant: false,
		mcp: { scope: "mcp:read", mailbox: true, untrusted: true, ...hints(true) },
		run: async (context: ToolRunContext, { messageId }: { messageId: string }) => {
			const { db, conversation } = await noteConversation(context, messageId);
			return { messageId, notes: await listConversationNotes(db, conversation, context.user.id) };
		},
	},
	{
		name: "add_conversation_note",
		description: "Add a note to the conversation containing an email. Everyone who can read the mailbox sees it above the thread, under this key's user. Set attachToMessage to make the note about that one email.",
		inputSchema: message.extend({ html: noteHtml, attachToMessage: z.boolean().optional() }),
		assistant: false,
		mcp: { scope: "mcp:organize", mailbox: true, untrusted: true, ...hints(false) },
		run: async (context: ToolRunContext, { messageId, html, attachToMessage }: { messageId: string; html: string; attachToMessage?: boolean }) => {
			const { db, conversation } = await noteConversation(context, messageId);
			return { messageId, note: await addConversationNote(db, conversation, context.user.id, { html, attachToMessage }) };
		},
	},
	{
		name: "update_conversation_note",
		description: "Replace the text of a note this key's user wrote, named by the noteId that list_conversation_notes or add_conversation_note returned.",
		inputSchema: message.extend({ noteId: z.string(), html: noteHtml }),
		assistant: false,
		mcp: { scope: "mcp:organize", mailbox: true, untrusted: true, ...hints(false) },
		run: async (context: ToolRunContext, { messageId, noteId, html }: { messageId: string; noteId: string; html: string }) => {
			const { db, conversation } = await noteConversation(context, messageId);
			const result = await updateConversationNote(db, conversation, context.user.id, noteId, html);
			if (!result.ok) throw new ToolFailure(result.error === "forbidden" ? "Only the author can change this note" : "Note not found");
			return { messageId, note: result.note };
		},
	},
	{
		name: "delete_conversation_note",
		description: "Delete a note from a conversation. The author may delete their note, and so may a user with full access to the mailbox.",
		inputSchema: message.extend({ noteId: z.string() }),
		assistant: false,
		mcp: { scope: "mcp:organize", mailbox: true, ...hints(false, true) },
		run: async (context: ToolRunContext, { messageId, noteId }: { messageId: string; noteId: string }) => {
			const { db, conversation } = await noteConversation(context, messageId);
			const result = await deleteConversationNote(db, conversation, context.user.id, noteId);
			if (!result.ok) throw new ToolFailure(result.error === "forbidden" ? "Only the author or a mailbox manager can delete this note" : "Note not found");
			return { messageId, noteId, deleted: true };
		},
	},
	{
		name: "list_labels",
		description: "List the labels of a mailbox, with the ids that label_emails and create_inbox_rule take. A label is a coloured name on messages and never moves mail.",
		inputSchema: z.object({}),
		assistant: true,
		mcp: { scope: "mcp:read", mailbox: true, ...hints(true) },
		run: async (context: ToolRunContext) => {
			const db = getDb(context.env);
			const access = await getMailboxAccessLevel(db, context.user, context.mailboxId);
			if (!access?.canRead) throw new ToolFailure("Permission denied");
			return { labels: await db.select({ id: labels.id, name: labels.name, color: labels.color, keyword: labels.keyword, sortOrder: labels.sortOrder }).from(labels).where(eq(labels.mailboxId, context.mailboxId)).orderBy(asc(labels.sortOrder), asc(labels.name)) };
		},
	},
	{
		name: "move_to_folder",
		description: "Move up to 20 emails into a folder of the mailbox. folderId comes from list_folders. Drafts cannot be moved.",
		inputSchema: z.object({ emailIds, folderId: id.describe("An id from list_folders.") }),
		assistant: false,
		mcp: { scope: "mcp:organize", mailbox: true, ...hints(false) },
		run: async (context: ToolRunContext, { emailIds: ids, folderId }: { emailIds: string[]; folderId: string }) => {
			const result = await moveOrLabel(context, { action: "folder", messageIds: ids, folderId });
			return { emailIds: result.applied.map((record) => record.id), skipped: result.skipped };
		},
	},
	{
		name: "label_emails",
		description: "Add or remove labels on up to 20 emails. The mail stays where it is. Label ids come from list_labels.",
		inputSchema: z.object({ emailIds, add: z.array(id).max(20).optional(), remove: z.array(id).max(20).optional() }),
		assistant: false,
		mcp: { scope: "mcp:organize", mailbox: true, idempotent: true, ...hints(false) },
		run: async (context: ToolRunContext, { emailIds: ids, add, remove }: { emailIds: string[]; add?: string[]; remove?: string[] }) => {
			const result = await moveOrLabel(context, { action: "label", messageIds: ids, add, remove });
			return { emailIds: result.applied.map((record) => record.id), applied: result.applied, skipped: result.skipped };
		},
	},
	{
		name: "create_inbox_rule",
		description: "Create a rule that files future mail of this mailbox into a folder and/or adds labels, or moves it to spam or trash. It cannot forward or reject.",
		inputSchema: z.object({
			matchField: z.enum(["email", "title", "content"]).optional().describe("Old single-condition form: email is the sender address, title the subject."),
			matchOperator: z.enum(["contains", "exact"]).optional(),
			matchValue: z.string().trim().min(1).max(500).optional(),
			destination: z.string().min(1).max(200).optional().describe('"spam", "trash" or "folder:<id from list_folders>". Omit when only adding labels.'),
			folderId: id.optional(),
			labelIds: z.array(id).max(20).optional(),
			name: z.string().trim().max(120).optional(),
			match: z.enum(["all", "any"]).optional().describe("Join the conditions with all or any."),
			conditions: z.array(z.object({ field: z.string().min(1).max(40), operator: z.string().min(1).max(40), value: z.string().max(500) })).min(1).max(10).optional().describe("Fields: email, sender, sender_name, recipient, title, content, attachment, size, mail_type."),
			actions: z.object({
				place: z.string().max(200).nullish().describe('"inbox", "archive", "spam", "trash" or "folder:<id>".'),
				labelIds: z.array(id).max(20).optional(),
				markRead: z.boolean().optional(),
				star: z.boolean().optional(),
				forwardTo: z.string().max(320).nullish().describe("Not allowed here."),
				keepCopy: z.boolean().optional(),
			}).optional(),
			continueRules: z.boolean().optional().describe("Let later rules add labels and flags."),
		}),
		assistant: false,
		mcp: { scope: "mcp:organize", mailbox: true, ...hints(false) },
		run: async (context: ToolRunContext, input: Record<string, unknown>) => createInboxRule(context, input),
	},
];
