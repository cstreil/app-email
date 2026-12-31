-- `$answered` and `$forwarded` live in their own table so code and plugins that
-- read `messages` keep working before this migration runs.
CREATE TABLE `message_flags` (
	`message_id` varchar(191) NOT NULL,
	`answered` boolean NOT NULL DEFAULT false,
	`forwarded` boolean NOT NULL DEFAULT false,
	CONSTRAINT `message_flags_message_id` PRIMARY KEY(`message_id`)
);
--> statement-breakpoint
ALTER TABLE `message_flags` ADD CONSTRAINT `message_flags_message_id_messages_id_fk` FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- The message a web or assistant draft replies to or forwards, carried through
-- the draft so sending marks the right message without reading its subject.
CREATE TABLE `message_draft_origins` (
	`draft_id` varchar(191) NOT NULL,
	`source_message_id` varchar(191),
	`kind` varchar(191) NOT NULL,
	CONSTRAINT `message_draft_origins_draft_id` PRIMARY KEY(`draft_id`)
);
--> statement-breakpoint
ALTER TABLE `message_draft_origins` ADD CONSTRAINT `message_draft_origins_draft_id_messages_id_fk` FOREIGN KEY (`draft_id`) REFERENCES `messages`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `message_draft_origins` ADD CONSTRAINT `message_draft_origins_source_message_id_messages_id_fk` FOREIGN KEY (`source_message_id`) REFERENCES `messages`(`id`) ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX `message_draft_origins_source_idx` ON `message_draft_origins` (`source_message_id`);
--> statement-breakpoint
CREATE TRIGGER message_flags_jmap_ai AFTER INSERT ON message_flags FOR EACH ROW
BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
	FROM messages m WHERE m.id = NEW.message_id AND m.mailbox_id IS NOT NULL;
END;
--> statement-breakpoint
CREATE TRIGGER message_flags_jmap_au AFTER UPDATE ON message_flags FOR EACH ROW
BEGIN
	IF NOT (OLD.answered <=> NEW.answered) OR NOT (OLD.forwarded <=> NEW.forwarded) THEN
		INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
		SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
		FROM messages m WHERE m.id = NEW.message_id AND m.mailbox_id IS NOT NULL;
	END IF;
END;
--> statement-breakpoint
CREATE TRIGGER message_flags_jmap_ad AFTER DELETE ON message_flags FOR EACH ROW
BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
	FROM messages m WHERE m.id = OLD.message_id AND m.mailbox_id IS NOT NULL;
END;
