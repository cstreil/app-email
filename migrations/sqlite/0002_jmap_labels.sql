-- A label shows in JMAP as one more mailbox of every message of its conversation, so putting one on or
-- taking it off is a change of those messages.
CREATE TRIGGER `jmap_changes_conversation_labels_ai` AFTER INSERT ON `conversation_labels` BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT mailbox_id, 'email', id, coalesce(thread_id, id), 'updated' FROM messages WHERE mailbox_id = NEW.mailbox_id AND thread_id = NEW.thread_key
	UNION
	SELECT mailbox_id, 'email', id, coalesce(thread_id, id), 'updated' FROM messages WHERE id = NEW.thread_key AND mailbox_id = NEW.mailbox_id;
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_changes_conversation_labels_ad` AFTER DELETE ON `conversation_labels` BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT mailbox_id, 'email', id, coalesce(thread_id, id), 'updated' FROM messages WHERE mailbox_id = OLD.mailbox_id AND thread_id = OLD.thread_key
	UNION
	SELECT mailbox_id, 'email', id, coalesce(thread_id, id), 'updated' FROM messages WHERE id = OLD.thread_key AND mailbox_id = OLD.mailbox_id;
END;
--> statement-breakpoint
-- Clients already hold the labelled mail without its labels.
INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM conversation_labels l CROSS JOIN messages m WHERE m.mailbox_id = l.mailbox_id AND m.thread_id = l.thread_key
UNION
SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM conversation_labels l CROSS JOIN messages m WHERE m.id = l.thread_key AND m.mailbox_id = l.mailbox_id;
