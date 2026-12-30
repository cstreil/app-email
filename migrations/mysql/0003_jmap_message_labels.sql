-- A label belongs to a single message, so putting one on or taking it off changes that message and the label's membership.
CREATE TRIGGER message_labels_jmap_ai AFTER INSERT ON message_labels FOR EACH ROW
BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
	FROM messages m WHERE m.id = NEW.message_id AND m.mailbox_id = NEW.mailbox_id;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
	VALUES (NEW.mailbox_id, 'label', NEW.label_id, NULL, 'updated');
END;
--> statement-breakpoint
CREATE TRIGGER message_labels_jmap_ad AFTER DELETE ON message_labels FOR EACH ROW
BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
	FROM messages m WHERE m.id = OLD.message_id AND m.mailbox_id = OLD.mailbox_id;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
	SELECT OLD.mailbox_id, 'label', OLD.label_id, NULL, 'updated' FROM labels l WHERE l.id = OLD.label_id;
END;
--> statement-breakpoint
CREATE TRIGGER labels_jmap_ai AFTER INSERT ON labels FOR EACH ROW
BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
	VALUES (NEW.mailbox_id, 'label', NEW.id, NULL, 'created');
END;
--> statement-breakpoint
CREATE TRIGGER labels_jmap_au AFTER UPDATE ON labels FOR EACH ROW
BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
	VALUES (NEW.mailbox_id, 'label', NEW.id, NULL, 'updated');
	IF NOT (OLD.keyword <=> NEW.keyword) THEN
		INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
		SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
		FROM message_labels ml JOIN messages m ON m.id = ml.message_id AND m.mailbox_id = ml.mailbox_id
		WHERE ml.label_id = NEW.id;
	END IF;
END;
--> statement-breakpoint
-- MySQL runs no triggers for rows a foreign key deletes, so a deleted label logs its messages itself.
CREATE TRIGGER labels_jmap_bd BEFORE DELETE ON labels FOR EACH ROW
BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
	FROM message_labels ml JOIN messages m ON m.id = ml.message_id AND m.mailbox_id = ml.mailbox_id
	WHERE ml.label_id = OLD.id;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
	VALUES (OLD.mailbox_id, 'label', OLD.id, NULL, 'destroyed');
END;
--> statement-breakpoint
-- Clients may already hold mail whose labels came from the old conversation table.
INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
SELECT DISTINCT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
FROM message_labels ml JOIN messages m ON m.id = ml.message_id AND m.mailbox_id = ml.mailbox_id;
