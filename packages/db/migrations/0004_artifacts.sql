CREATE TABLE "forge"."artifacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"step_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"sha256" text NOT NULL,
	"size" bigint NOT NULL,
	"status" text NOT NULL,
	"object_key" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "artifacts_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "artifacts_organization_id_step_id_kind_key_unique" UNIQUE("organization_id","step_id","kind","key"),
	CONSTRAINT "artifact_kind" CHECK ("forge"."artifacts"."kind" in ('plan','diff','log','report','checkpoint')),
	CONSTRAINT "artifact_sha256" CHECK ("forge"."artifacts"."sha256" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "artifact_size" CHECK ("forge"."artifacts"."size" >= 0),
	CONSTRAINT "artifact_status" CHECK ("forge"."artifacts"."status" in ('pending','ready','expired','removed'))
);
--> statement-breakpoint
ALTER TABLE "forge"."artifacts" ADD CONSTRAINT "artifacts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "forge"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."artifacts" ADD CONSTRAINT "parent_step_id_fk" FOREIGN KEY ("organization_id","step_id") REFERENCES "forge"."steps"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "artifact_expiry" ON "forge"."artifacts" USING btree ("expires_at");