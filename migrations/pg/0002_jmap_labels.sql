-- A label shows in JMAP as one more mailbox of every message of its conversation, so putting one on or
-- taking it off is a change of those messages.
CREATE FUNCTION mailflare_conversation_labels_changed() RETURNS trigger AS $$
DECLARE
	label conversation_labels%ROWTYPE;
BEGIN
	IF TG_OP = 'DELETE' THEN label := OLD; ELSE label := NEW; END IF;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM messages m WHERE m.mailbox_id = label.mailbox_id AND m.thread_id = label.thread_key
	UNION
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM messages m WHERE m.id = label.thread_key AND m.mailbox_id = label.mailbox_id;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER conversation_labels_jmap AFTER INSERT OR DELETE ON conversation_labels
FOR EACH ROW EXECUTE FUNCTION mailflare_conversation_labels_changed();
--> statement-breakpoint
-- Clients already hold the labelled mail without its labels.
INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM conversation_labels l JOIN messages m ON m.mailbox_id = l.mailbox_id AND m.thread_id = l.thread_key
UNION
SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM conversation_labels l JOIN messages m ON m.id = l.thread_key AND m.mailbox_id = l.mailbox_id;
