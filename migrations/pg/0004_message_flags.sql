-- `$answered` and `$forwarded` live in their own table so code and plugins that
-- read `messages` keep working before this migration runs.
CREATE TABLE "message_flags" (
	"message_id" text PRIMARY KEY NOT NULL,
	"answered" boolean DEFAULT false NOT NULL,
	"forwarded" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "message_flags" ADD CONSTRAINT "message_flags_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- The message a web or assistant draft replies to or forwards, carried through
-- the draft so sending marks the right message without reading its subject.
CREATE TABLE "message_draft_origins" (
	"draft_id" text PRIMARY KEY NOT NULL,
	"source_message_id" text,
	"kind" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "message_draft_origins" ADD CONSTRAINT "message_draft_origins_draft_id_messages_id_fk" FOREIGN KEY ("draft_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "message_draft_origins" ADD CONSTRAINT "message_draft_origins_source_message_id_messages_id_fk" FOREIGN KEY ("source_message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "message_draft_origins_source_idx" ON "message_draft_origins" USING btree ("source_message_id");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION mailflare_message_flags_changed() RETURNS trigger AS $$
DECLARE
	flag message_flags%ROWTYPE;
BEGIN
	IF TG_OP = 'UPDATE' AND OLD.answered IS NOT DISTINCT FROM NEW.answered AND OLD.forwarded IS NOT DISTINCT FROM NEW.forwarded THEN
		RETURN NULL;
	END IF;
	IF TG_OP = 'DELETE' THEN flag := OLD; ELSE flag := NEW; END IF;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated'
	FROM messages m WHERE m.id = flag.message_id AND m.mailbox_id IS NOT NULL;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER message_flags_jmap AFTER INSERT OR UPDATE OR DELETE ON message_flags
FOR EACH ROW EXECUTE FUNCTION mailflare_message_flags_changed();
