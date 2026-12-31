CREATE TABLE forge.runners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES forge.organizations(id) ON DELETE RESTRICT,
  token_sha256 bytea UNIQUE NOT NULL CHECK (octet_length(token_sha256) = 32),
  session_id uuid,
  last_seen_at timestamptz,
  revoked_at timestamptz
);
--> statement-breakpoint
CREATE FUNCTION forge.guard_runner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.organization_id) IS DISTINCT FROM (OLD.id, OLD.organization_id) THEN
    RAISE EXCEPTION 'immutable runner identity';
  END IF;
  IF NEW.token_sha256 <> OLD.token_sha256 OR NEW.revoked_at IS NOT NULL THEN
    NEW.session_id := NULL;
    NEW.last_seen_at := NULL;
  ELSIF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'rotate runner credential before reactivation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER guard_runner BEFORE UPDATE ON forge.runners
FOR EACH ROW EXECUTE FUNCTION forge.guard_runner();
--> statement-breakpoint
CREATE VIEW forge.runner_presence AS
SELECT id, organization_id, coalesce(revoked_at IS NULL AND session_id IS NOT NULL
  AND last_seen_at > clock_timestamp() - interval '45 seconds', false) AS online
FROM forge.runners;
