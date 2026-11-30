-- P11a (docs/p11-plan.md §3): CSV/XLSX imports of people, companies and leads. The file stays in object storage; a
-- job validates (dry run) or writes it in chunks with the uploader's rights, resumable after a crash (lease).

CREATE TABLE record_imports (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id),
  type             text NOT NULL CHECK (type IN ('contact', 'account', 'lead')),
  file_key         text NOT NULL CHECK (length(file_key) <= 300),
  file_name        text NOT NULL CHECK (length(btrim(file_name)) BETWEEN 1 AND 255),
  file_size        integer NOT NULL CHECK (file_size > 0),
  format           text NOT NULL CHECK (format IN ('csv', 'xlsx')),
  headers          text[] NOT NULL DEFAULT '{}',
  sample           jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(sample) = 'array'),
  -- Column index (as text) → target field; set before a dry run or a run.
  mapping          jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(mapping) = 'object'),
  duplicate_policy text NOT NULL DEFAULT 'skip' CHECK (duplicate_policy IN ('skip', 'update', 'create')),
  -- uploaded → (validating → validated) → queued → running → done | failed; cancelled from any but done.
  status           text NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded', 'validating', 'validated', 'queued', 'running', 'done', 'failed', 'cancelled')),
  mode             text NOT NULL DEFAULT 'run' CHECK (mode IN ('dry_run', 'run')),
  total            integer NOT NULL DEFAULT 0,
  processed        integer NOT NULL DEFAULT 0,
  created          integer NOT NULL DEFAULT 0,
  updated          integer NOT NULL DEFAULT 0,
  skipped          integer NOT NULL DEFAULT 0,
  failed           integer NOT NULL DEFAULT 0,
  -- The result of the last dry run (counts), kept when the real run starts.
  dry_run          jsonb,
  -- Resume point (data row index) and the lease of the run that holds it.
  next_row         integer NOT NULL DEFAULT 0,
  started_at       timestamptz,
  attempts         integer NOT NULL DEFAULT 0,
  error            text CHECK (length(error) <= 500),
  created_by       uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX record_imports_list ON record_imports (tenant_id, created_by, created_at DESC);

CREATE TABLE record_import_errors (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  import_id uuid NOT NULL,
  mode      text NOT NULL CHECK (mode IN ('dry_run', 'run')),
  line      integer NOT NULL,
  field     text NOT NULL DEFAULT '' CHECK (length(field) <= 120),
  message   text NOT NULL CHECK (length(message) <= 500),
  PRIMARY KEY (tenant_id, import_id, mode, line, field),
  FOREIGN KEY (tenant_id, import_id) REFERENCES record_imports (tenant_id, id) ON DELETE CASCADE
);

-- A data row written by a run, in the same transaction as the record: a run taken over after a crash skips it.
CREATE TABLE record_import_rows (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  import_id uuid NOT NULL,
  line      integer NOT NULL,
  outcome   text NOT NULL CHECK (outcome IN ('created', 'updated')),
  PRIMARY KEY (tenant_id, import_id, line),
  FOREIGN KEY (tenant_id, import_id) REFERENCES record_imports (tenant_id, id) ON DELETE CASCADE
);

-- Imports to work on, of every tenant: queued, or running with a lease not renewed for 10 minutes.
CREATE FUNCTION app.record_imports_due(p_limit integer) RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT i.tenant_id, i.id FROM record_imports i
  WHERE i.status IN ('queued', 'validating') OR (i.status = 'running' AND i.started_at < now() - interval '10 minutes')
  ORDER BY i.created_at LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION app.record_imports_due(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.record_imports_due(integer) TO flexa_app;

-- Old import files and finished imports go after the retention period (privacy.retention, daily job).
CREATE FUNCTION app.record_imports_expired(p_days integer, p_limit integer) RETURNS TABLE (tenant_id uuid, id uuid, file_key text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT i.tenant_id, i.id, i.file_key FROM record_imports i
  WHERE i.created_at < now() - make_interval(days => p_days) ORDER BY i.created_at LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION app.record_imports_expired(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.record_imports_expired(integer, integer) TO flexa_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['record_imports', 'record_import_errors', 'record_import_rows'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I AS RESTRICTIVE USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id())', t);
    EXECUTE format('CREATE POLICY tenant_access ON %I USING (true) WITH CHECK (true)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO flexa_app', t);
  END LOOP;
END $$;
