CREATE SCHEMA "forge";
--> statement-breakpoint
CREATE TABLE "forge"."credential_refs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid,
	"reference" uuid NOT NULL,
	CONSTRAINT "credential_refs_organization_id_reference_unique" UNIQUE("organization_id","reference")
);
--> statement-breakpoint
CREATE TABLE "forge"."events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"sequence" bigint NOT NULL,
	"type" text NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "events_organization_id_session_id_sequence_unique" UNIQUE("organization_id","session_id","sequence"),
	CONSTRAINT "event_sequence" CHECK ("forge"."events"."sequence" >= 0)
);
--> statement-breakpoint
CREATE TABLE "forge"."leases" (
	"organization_id" uuid NOT NULL,
	"step_id" uuid NOT NULL,
	"runner_id" text NOT NULL,
	"fencing_token" bigint NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "leases_organization_id_step_id_pk" PRIMARY KEY("organization_id","step_id"),
	CONSTRAINT "positive_token" CHECK ("forge"."leases"."fencing_token" > 0)
);
--> statement-breakpoint
CREATE TABLE "forge"."memberships" (
	"organization_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"role" text NOT NULL,
	CONSTRAINT "memberships_organization_id_user_id_pk" PRIMARY KEY("organization_id","user_id"),
	CONSTRAINT "member_role" CHECK ("forge"."memberships"."role" in ('admin','operator','reader'))
);
--> statement-breakpoint
CREATE TABLE "forge"."organizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	CONSTRAINT "organizations_slug_unique" UNIQUE("slug"),
	CONSTRAINT "slug_format" CHECK ("forge"."organizations"."slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
);
--> statement-breakpoint
CREATE TABLE "forge"."project_repositories" (
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	CONSTRAINT "project_repositories_organization_id_project_id_repository_id_pk" PRIMARY KEY("organization_id","project_id","repository_id")
);
--> statement-breakpoint
CREATE TABLE "forge"."projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"slug" text NOT NULL,
	CONSTRAINT "projects_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "projects_organization_id_slug_unique" UNIQUE("organization_id","slug"),
	CONSTRAINT "slug_format" CHECK ("forge"."projects"."slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
);
--> statement-breakpoint
CREATE TABLE "forge"."repositories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"canonical_url" text NOT NULL,
	CONSTRAINT "repositories_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "repositories_organization_id_canonical_url_unique" UNIQUE("organization_id","canonical_url"),
	CONSTRAINT "canonical_git_url" CHECK ("forge"."repositories"."canonical_url" ~ '^https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(/[^/?#[:space:]]+)+$' AND "forge"."repositories"."canonical_url" !~ '[.]git$')
);
--> statement-breakpoint
CREATE TABLE "forge"."runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	CONSTRAINT "runs_organization_id_id_unique" UNIQUE("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "forge"."sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"step_id" uuid NOT NULL,
	CONSTRAINT "sessions_organization_id_id_unique" UNIQUE("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "forge"."steps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"position" bigint NOT NULL,
	CONSTRAINT "steps_organization_id_id_unique" UNIQUE("organization_id","id"),
	CONSTRAINT "steps_organization_id_run_id_position_unique" UNIQUE("organization_id","run_id","position"),
	CONSTRAINT "step_position" CHECK ("forge"."steps"."position" >= 0)
);
--> statement-breakpoint
CREATE TABLE "forge"."tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"key" text NOT NULL,
	CONSTRAINT "tasks_organization_id_project_id_id_unique" UNIQUE("organization_id","project_id","id"),
	CONSTRAINT "tasks_organization_id_project_id_key_unique" UNIQUE("organization_id","project_id","key")
);
--> statement-breakpoint
ALTER TABLE "forge"."credential_refs" ADD CONSTRAINT "credential_refs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "forge"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."credential_refs" ADD CONSTRAINT "parent_project_id_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "forge"."projects"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."events" ADD CONSTRAINT "events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "forge"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."events" ADD CONSTRAINT "parent_session_id_fk" FOREIGN KEY ("organization_id","session_id") REFERENCES "forge"."sessions"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."leases" ADD CONSTRAINT "leases_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "forge"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."leases" ADD CONSTRAINT "parent_step_id_fk" FOREIGN KEY ("organization_id","step_id") REFERENCES "forge"."steps"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."memberships" ADD CONSTRAINT "memberships_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "forge"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."project_repositories" ADD CONSTRAINT "project_repositories_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "forge"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."project_repositories" ADD CONSTRAINT "parent_project_id_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "forge"."projects"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."project_repositories" ADD CONSTRAINT "parent_repository_id_fk" FOREIGN KEY ("organization_id","repository_id") REFERENCES "forge"."repositories"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."projects" ADD CONSTRAINT "projects_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "forge"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."repositories" ADD CONSTRAINT "repositories_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "forge"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."runs" ADD CONSTRAINT "runs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "forge"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."runs" ADD CONSTRAINT "run_task_fk" FOREIGN KEY ("organization_id","project_id","task_id") REFERENCES "forge"."tasks"("organization_id","project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."runs" ADD CONSTRAINT "run_repo_fk" FOREIGN KEY ("organization_id","project_id","repository_id") REFERENCES "forge"."project_repositories"("organization_id","project_id","repository_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."sessions" ADD CONSTRAINT "sessions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "forge"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."sessions" ADD CONSTRAINT "parent_step_id_fk" FOREIGN KEY ("organization_id","step_id") REFERENCES "forge"."steps"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."steps" ADD CONSTRAINT "steps_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "forge"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."steps" ADD CONSTRAINT "parent_run_id_fk" FOREIGN KEY ("organization_id","run_id") REFERENCES "forge"."runs"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."tasks" ADD CONSTRAINT "tasks_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "forge"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forge"."tasks" ADD CONSTRAINT "parent_project_id_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "forge"."projects"("organization_id","id") ON DELETE restrict ON UPDATE no action;