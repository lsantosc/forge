CREATE TABLE forge.github_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES forge.organizations(id),
  installation_id bigint NOT NULL CHECK (installation_id > 0),
  selection jsonb NOT NULL,
  consumed boolean NOT NULL DEFAULT false
);
--> statement-breakpoint
CREATE TABLE forge.github_installations (
  installation_id bigint PRIMARY KEY CHECK (installation_id > 0),
  organization_id uuid NOT NULL REFERENCES forge.organizations(id),
  account_id bigint NOT NULL CHECK (account_id > 0),
  status text NOT NULL CHECK (status IN ('active','suspended','revoked')),
  UNIQUE (organization_id, installation_id)
);
--> statement-breakpoint
CREATE TABLE forge.github_grants (
  organization_id uuid NOT NULL,
  installation_id bigint NOT NULL,
  repository_id uuid NOT NULL,
  github_repo_id bigint NOT NULL CHECK (github_repo_id > 0),
  canonical_url text NOT NULL,
  PRIMARY KEY (installation_id, repository_id),
  UNIQUE (installation_id, github_repo_id),
  FOREIGN KEY (organization_id, installation_id) REFERENCES forge.github_installations(organization_id, installation_id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, repository_id) REFERENCES forge.repositories(organization_id,id) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE TABLE forge.github_deliveries (
  app_id bigint NOT NULL CHECK (app_id > 0),
  delivery_id text NOT NULL,
  digest char(64) NOT NULL,
  PRIMARY KEY (app_id, delivery_id)
);
