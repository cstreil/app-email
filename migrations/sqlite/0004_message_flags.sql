-- `$answered` and `$forwarded` live in their own table so code and plugins that
-- read `messages` keep working before this migration runs.
CREATE TABLE `message_flags` (
	`message_id` text PRIMARY KEY NOT NULL,
	`answered` integer DEFAULT false NOT NULL,
	`forwarded` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
-- The message a web or assistant draft replies to or forwards, carried through
-- the draft so sending marks the right message without reading its subject.
CREATE TABLE `message_draft_origins` (
	`draft_id` text PRIMARY KEY NOT NULL,
	`source_message_id` text,
	`kind` text NOT NULL,
	FOREIGN KEY (`draft_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `message_draft_origins_source_idx` ON `message_draft_origins` (`source_message_id`);
--> statement-breakpoint
CREATE TRIGGER `jmap_changes_message_flags_ai` AFTER INSERT ON `message_flags` BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM messages m WHERE m.id = NEW.message_id AND m.mailbox_id IS NOT NULL;
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_changes_message_flags_au` AFTER UPDATE OF `answered`, `forwarded` ON `message_flags`
WHEN NEW.`answered` IS NOT OLD.`answered` OR NEW.`forwarded` IS NOT OLD.`forwarded` BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM messages m WHERE m.id = NEW.message_id AND m.mailbox_id IS NOT NULL;
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_changes_message_flags_ad` AFTER DELETE ON `message_flags` BEGIN
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM messages m WHERE m.id = OLD.message_id AND m.mailbox_id IS NOT NULL;
END;
