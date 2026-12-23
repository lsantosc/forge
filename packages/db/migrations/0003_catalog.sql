CREATE TABLE "forge"."idempotency_keys" (
	"organization_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"path" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"response" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "idempotency_keys_organization_id_user_id_path_key_pk" PRIMARY KEY("organization_id","user_id","path","key")
);
--> statement-breakpoint
CREATE TABLE "forge"."project_defaults" (
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	CONSTRAINT "project_defaults_organization_id_project_id_pk" PRIMARY KEY("organization_id","project_id")
);
--> statement-breakpoint
ALTER TABLE "forge"."tasks" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "forge"."tasks" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "forge"."idempotency_keys" ADD CONSTRAINT "idempotency_keys_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "forge"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."project_defaults" ADD CONSTRAINT "project_defaults_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "forge"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."project_defaults" ADD CONSTRAINT "default_link_fk" FOREIGN KEY ("organization_id","project_id","repository_id") REFERENCES "forge"."project_repositories"("organization_id","project_id","repository_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idempotency_expiry" ON "forge"."idempotency_keys" USING btree ("expires_at");