CREATE TABLE "forge"."linear_connections" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"secret_ref" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "forge"."linear_mappings" (
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"linear_project_id" uuid NOT NULL,
	CONSTRAINT "linear_mappings_organization_id_project_id_pk" PRIMARY KEY("organization_id","project_id")
);
--> statement-breakpoint
ALTER TABLE "forge"."tasks" ADD COLUMN "linear_issue_id" uuid;--> statement-breakpoint
ALTER TABLE "forge"."tasks" ADD COLUMN "linear_comments" jsonb;--> statement-breakpoint
ALTER TABLE "forge"."linear_connections" ADD CONSTRAINT "linear_connections_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "forge"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."linear_mappings" ADD CONSTRAINT "linear_mappings_organization_id_linear_connections_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "forge"."linear_connections"("organization_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."linear_mappings" ADD CONSTRAINT "parent_project_id_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "forge"."projects"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."tasks" ADD CONSTRAINT "task_linear_issue_unique" UNIQUE("organization_id","project_id","linear_issue_id");--> statement-breakpoint
ALTER TABLE "forge"."tasks" ADD CONSTRAINT "task_linear_snapshot" CHECK (("forge"."tasks"."linear_issue_id" is null and "forge"."tasks"."linear_comments" is null) or
      ("forge"."tasks"."linear_issue_id" is not null and "forge"."tasks"."linear_comments" is not null and jsonb_typeof("forge"."tasks"."linear_comments") = 'array'));