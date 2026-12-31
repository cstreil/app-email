-- A label belongs to a single message, so putting one on or taking it off changes that message and the label's membership.
CREATE TRIGGER `jmap_changes_message_labels_ai` AFTER INSERT ON `message_labels` BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM messages m WHERE m.id = NEW.message_id AND m.mailbox_id = NEW.mailbox_id;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	VALUES (NEW.mailbox_id, 'label', NEW.label_id, NULL, 'updated');
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_changes_message_labels_ad` AFTER DELETE ON `message_labels` BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM messages m WHERE m.id = OLD.message_id AND m.mailbox_id = OLD.mailbox_id;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT OLD.mailbox_id, 'label', OLD.label_id, NULL, 'updated' WHERE EXISTS (SELECT 1 FROM labels l WHERE l.id = OLD.label_id);
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_changes_labels_ai` AFTER INSERT ON `labels` BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	VALUES (NEW.mailbox_id, 'label', NEW.id, NULL, 'created');
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_changes_labels_au` AFTER UPDATE ON `labels` BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	VALUES (NEW.mailbox_id, 'label', NEW.id, NULL, 'updated');
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_changes_labels_au_keyword` AFTER UPDATE OF `keyword` ON `labels` WHEN NEW.`keyword` IS NOT OLD.`keyword` BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
	FROM message_labels ml JOIN messages m ON m.id = ml.message_id AND m.mailbox_id = ml.mailbox_id
	WHERE ml.label_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_changes_labels_ad` BEFORE DELETE ON `labels` BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
	FROM message_labels ml JOIN messages m ON m.id = ml.message_id AND m.mailbox_id = ml.mailbox_id
	WHERE ml.label_id = OLD.id;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	VALUES (OLD.mailbox_id, 'label', OLD.id, NULL, 'destroyed');
END;
--> statement-breakpoint
-- Clients may already hold mail whose labels came from the old conversation table.
INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
SELECT DISTINCT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
FROM message_labels ml JOIN messages m ON m.id = ml.message_id AND m.mailbox_id = ml.mailbox_id;
