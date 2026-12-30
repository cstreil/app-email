-- A label belongs to a single message, so putting one on or taking it off changes that message only.
CREATE OR REPLACE FUNCTION mailflare_message_labels_changed() RETURNS trigger AS $$
DECLARE
	label message_labels%ROWTYPE;
BEGIN
	IF TG_OP = 'DELETE' THEN label := OLD; ELSE label := NEW; END IF;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
	FROM messages m WHERE m.id = label.message_id AND m.mailbox_id = label.mailbox_id;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER message_labels_jmap AFTER INSERT OR DELETE ON message_labels
FOR EACH ROW EXECUTE FUNCTION mailflare_message_labels_changed();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION mailflare_labels_jmap_deleted() RETURNS trigger AS $$
BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
	FROM message_labels ml JOIN messages m ON m.id = ml.message_id AND m.mailbox_id = ml.mailbox_id
	WHERE ml.label_id = OLD.id;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER labels_jmap_ad AFTER DELETE ON labels
FOR EACH ROW EXECUTE FUNCTION mailflare_labels_jmap_deleted();
--> statement-breakpoint
-- Clients may already hold mail whose labels came from the old conversation table.
INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
SELECT DISTINCT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
FROM message_labels ml JOIN messages m ON m.id = ml.message_id AND m.mailbox_id = ml.mailbox_id;
