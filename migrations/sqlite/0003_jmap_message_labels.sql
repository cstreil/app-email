-- A label belongs to a single message, so putting one on or taking it off changes that message only.
CREATE TRIGGER `jmap_changes_message_labels_ai` AFTER INSERT ON `message_labels` BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM messages m WHERE m.id = NEW.message_id AND m.mailbox_id = NEW.mailbox_id;
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_changes_message_labels_ad` AFTER DELETE ON `message_labels` BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM messages m WHERE m.id = OLD.message_id AND m.mailbox_id = OLD.mailbox_id;
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_changes_labels_ad` BEFORE DELETE ON `labels` BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
	FROM message_labels ml JOIN messages m ON m.id = ml.message_id AND m.mailbox_id = ml.mailbox_id
	WHERE ml.label_id = OLD.id;
END;
--> statement-breakpoint
-- Clients may already hold mail whose labels came from the old conversation table.
INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
SELECT DISTINCT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
FROM message_labels ml JOIN messages m ON m.id = ml.message_id AND m.mailbox_id = ml.mailbox_id;
