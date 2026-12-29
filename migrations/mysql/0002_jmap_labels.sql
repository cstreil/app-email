-- A label shows in JMAP as one more mailbox of every message of its conversation, so putting one on or
-- taking it off is a change of those messages.
CREATE TRIGGER conversation_labels_jmap_ai AFTER INSERT ON conversation_labels FOR EACH ROW
BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM messages m WHERE m.mailbox_id = NEW.mailbox_id AND m.thread_id = NEW.thread_key
	UNION
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM messages m WHERE m.id = NEW.thread_key AND m.mailbox_id = NEW.mailbox_id;
END;
--> statement-breakpoint
CREATE TRIGGER conversation_labels_jmap_ad AFTER DELETE ON conversation_labels FOR EACH ROW
BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM messages m WHERE m.mailbox_id = OLD.mailbox_id AND m.thread_id = OLD.thread_key
	UNION
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM messages m WHERE m.id = OLD.thread_key AND m.mailbox_id = OLD.mailbox_id;
END;
--> statement-breakpoint
-- MySQL runs no triggers for rows a foreign key deletes, so a deleted label logs its conversations itself.
CREATE TRIGGER folders_labels_jmap_bd BEFORE DELETE ON folders FOR EACH ROW
BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM conversation_labels l JOIN messages m ON m.mailbox_id = l.mailbox_id AND m.thread_id = l.thread_key WHERE l.folder_id = OLD.id
	UNION
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM conversation_labels l JOIN messages m ON m.id = l.thread_key AND m.mailbox_id = l.mailbox_id WHERE l.folder_id = OLD.id;
END;
--> statement-breakpoint
-- Clients already hold the labelled mail without its labels.
INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM conversation_labels l JOIN messages m ON m.mailbox_id = l.mailbox_id AND m.thread_id = l.thread_key
UNION
SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM conversation_labels l JOIN messages m ON m.id = l.thread_key AND m.mailbox_id = l.mailbox_id;
