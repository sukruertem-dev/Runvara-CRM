-- P10c (docs/p10-plan.md §17–22): the Data Service (DS-01…09) and the Asterisk ARI provider. Service clients with
-- their own keys (resolved before any tenant is known), the access log, dialer lists and CDR imports; ARI options on
-- the provider row.

CREATE TABLE data_service_clients (
  id                    uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id             uuid NOT NULL REFERENCES tenants (id),
  name                  text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  prefix                text NOT NULL UNIQUE CHECK (prefix ~ '^[a-z0-9]{8}$'),
  key_hash              bytea NOT NULL UNIQUE,
  scopes                text[] NOT NULL CHECK (scopes <@ ARRAY['lookup', 'routing', 'ingest', 'dialer_export'] AND cardinality(scopes) >= 1),
  -- The records the client may see: never wider than the tenant's sales mode (checked by the API).
  segments              segment[] NOT NULL CHECK (cardinality(segments) BETWEEN 1 AND 2),
  -- Fields the client may receive; the tenant policy (`data_service.field_policy`) narrows them further.
  fields                text[] NOT NULL CHECK (cardinality(fields) BETWEEN 1 AND 20),
  ip_allowlist          text[] NOT NULL DEFAULT '{}' CHECK (cardinality(ip_allowlist) <= 50),
  -- mTLS: SHA-256 of the client certificate (hex, lower case); null = API key only.
  cert_sha256           text CHECK (cert_sha256 ~ '^[0-9a-f]{64}$'),
  rate_limit_per_minute integer NOT NULL DEFAULT 1200 CHECK (rate_limit_per_minute BETWEEN 1 AND 100000),
  -- Ingestion posts events and CDR of this provider (required for the `ingest` scope).
  provider_id           uuid,
  created_by            uuid NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  revoked_at            timestamptz,
  last_used_at          timestamptz,
  version               integer NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name),
  CHECK (NOT ('ingest' = ANY (scopes)) OR provider_id IS NOT NULL),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, provider_id) REFERENCES telephony_providers (tenant_id, id)
);

-- A client authenticates before any tenant context exists (like API keys, B1).
CREATE FUNCTION app.resolve_ds_client(p_hash bytea)
RETURNS TABLE (client_id uuid, tenant_id uuid, scopes text[], segments text[], fields text[], ip_allowlist text[], cert_sha256 text,
               rate_limit_per_minute integer, provider_id uuid, version integer, tenant_status text, module_enabled boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT c.id, c.tenant_id, c.scopes, c.segments::text[], c.fields, c.ip_allowlist, c.cert_sha256, c.rate_limit_per_minute, c.provider_id, c.version,
         t.status, coalesce((SELECT m.enabled FROM tenant_modules m WHERE m.tenant_id = c.tenant_id AND m.module_id = 'data_service'), false)
  FROM data_service_clients c JOIN tenants t ON t.id = c.tenant_id
  WHERE c.key_hash = p_hash AND c.revoked_at IS NULL
$$;
REVOKE ALL ON FUNCTION app.resolve_ds_client(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_ds_client(bytea) TO flexa_app;

-- Every request (DS-08). Kept 90 days (B136): `app.ds_access_log_prune` runs daily.
CREATE TABLE data_service_access_log (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id),
  client_id       uuid NOT NULL,
  endpoint        text NOT NULL CHECK (endpoint IN ('lookup', 'routing', 'events', 'cdr_import', 'import_status', 'dialer_export')),
  -- HMAC-free SHA-256 of the E.164 number: joins requests about one number without storing it.
  phone_hash      bytea,
  outcome         text NOT NULL CHECK (outcome IN ('hit', 'miss', 'field_denied', 'accepted', 'rejected', 'timeout', 'error', 'exported')),
  status          smallint NOT NULL,
  latency_ms      integer NOT NULL CHECK (latency_ms >= 0),
  cached          boolean NOT NULL DEFAULT false,
  fields_returned text[] NOT NULL DEFAULT '{}',
  fields_denied   text[] NOT NULL DEFAULT '{}',
  at              timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, client_id) REFERENCES data_service_clients (tenant_id, id)
);
CREATE INDEX data_service_access_log_client ON data_service_access_log (tenant_id, client_id, at DESC);
CREATE INDEX data_service_access_log_at ON data_service_access_log (at);

CREATE FUNCTION app.ds_access_log_prune(p_before timestamptz) RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  WITH d AS (DELETE FROM data_service_access_log WHERE at < p_before RETURNING 1) SELECT count(*)::int FROM d
$$;
REVOKE ALL ON FUNCTION app.ds_access_log_prune(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ds_access_log_prune(timestamptz) TO flexa_app;

-- CDR files posted by a client (DS-05): processed by a job, idempotent through the reconciliation events.
CREATE TABLE data_service_imports (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  client_id   uuid NOT NULL,
  provider_id uuid NOT NULL,
  format      text NOT NULL CHECK (format IN ('ndjson', 'csv')),
  body        text NOT NULL CHECK (length(body) <= 5242880),
  status      text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  total       integer NOT NULL DEFAULT 0,
  applied     integer NOT NULL DEFAULT 0,
  skipped     integer NOT NULL DEFAULT 0,
  errors      jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(errors) = 'array'),
  -- A run's lease: renewed while it works; a run whose process died is taken again after 10 minutes (3 tries).
  started_at  timestamptz,
  attempts    integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES data_service_clients (tenant_id, id),
  FOREIGN KEY (tenant_id, provider_id) REFERENCES telephony_providers (tenant_id, id)
);

CREATE FUNCTION app.ds_imports_due(p_limit integer) RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT i.tenant_id, i.id FROM data_service_imports i
  WHERE i.status = 'queued' OR (i.status = 'running' AND i.started_at < now() - interval '10 minutes')
  ORDER BY i.created_at LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION app.ds_imports_due(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ds_imports_due(integer) TO flexa_app;

-- Dialer lists (DS-06, B137): who a PBX dialer may call. Campaigns and pacing come with the dialer (P11).
CREATE TABLE dialer_lists (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  segment    segment NOT NULL,
  name       text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  -- B2C audience: any of the tags and any of the RFM segments (empty = everyone of the segment).
  tags       text[] NOT NULL DEFAULT '{}' CHECK (cardinality(tags) <= 20),
  rfm        text[] NOT NULL DEFAULT '{}' CHECK (rfm <@ ARRAY['champions', 'loyal', 'new', 'at_risk', 'hibernating', 'regular']),
  -- A team's list holds only customers owned by its members; null = the whole segment (Admin).
  team_id    uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version    integer NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name),
  CHECK (segment = 'b2c' OR (cardinality(tags) = 0 AND cardinality(rfm) = 0)),
  FOREIGN KEY (tenant_id, team_id) REFERENCES teams (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER dialer_lists_touch BEFORE UPDATE ON dialer_lists FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- ARI: app name, trunk channel prefix, outbound context, agent technology (validated by the API).
ALTER TABLE telephony_providers ADD COLUMN options jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(options) = 'object');
-- CDR imported through the Data Service is reconciled like a pulled CDR.
ALTER TABLE telephony_reconciliations DROP CONSTRAINT telephony_reconciliations_trigger_check;
ALTER TABLE telephony_reconciliations ADD CONSTRAINT telephony_reconciliations_trigger_check CHECK (trigger IN ('schedule', 'reconnect', 'manual', 'import'));

-- The ARI gateway connects to every active ARI provider (all tenants).
CREATE FUNCTION app.telephony_ari_providers() RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT p.tenant_id, p.id FROM telephony_providers p JOIN tenant_modules m ON m.tenant_id = p.tenant_id AND m.module_id = 'call_center' AND m.enabled
  JOIN tenants t ON t.id = p.tenant_id AND t.status IN ('trial', 'active')
  WHERE p.status = 'active' AND p.kind = 'asterisk_ari' ORDER BY p.id
$$;
REVOKE ALL ON FUNCTION app.telephony_ari_providers() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.telephony_ari_providers() TO flexa_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['data_service_clients', 'data_service_access_log', 'data_service_imports', 'dialer_lists'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I AS RESTRICTIVE USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id())', t);
    EXECUTE format('CREATE POLICY tenant_access ON %I USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;
CREATE POLICY segment_isolation ON dialer_lists AS RESTRICTIVE USING (segment = ANY (app.segments())) WITH CHECK (segment = ANY (app.segments()));
GRANT SELECT, INSERT, UPDATE ON data_service_clients, data_service_imports TO flexa_app;
GRANT SELECT, INSERT ON data_service_access_log TO flexa_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON dialer_lists TO flexa_app;
