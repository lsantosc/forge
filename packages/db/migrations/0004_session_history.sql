ALTER TABLE "forge"."events" ADD COLUMN "data" jsonb;--> statement-breakpoint
ALTER TABLE "forge"."sessions" ADD COLUMN "native_id" text;--> statement-breakpoint
ALTER TABLE "forge"."sessions" ADD COLUMN "context" jsonb;--> statement-breakpoint
ALTER TABLE "forge"."sessions" ADD CONSTRAINT "session_identity" CHECK (("forge"."sessions"."native_id" is null) = ("forge"."sessions"."context" is null));