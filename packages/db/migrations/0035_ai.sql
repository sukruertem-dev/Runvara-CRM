-- P12a (docs/p12-plan.md §3, ADR-0022, ADR-0025): the AI assistant's foundation. A platform model registry, the platform
-- kill switch, the tenant glossary and request metadata. No table holds a prompt or a model answer (AIG-05).

-- ------------------------------------------------------------------------------------------- platform
-- Models the platform may route to. Not tenant data: the operator manages it; tenants pick from the active ones.
CREATE TABLE ai_models (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  key           text NOT NULL UNIQUE CHECK (key ~ '^[a-z0-9][a-z0-9._:-]{1,79}$'),
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  -- The name the model server knows it by (e.g. qwen3:1.7b) and the version pinned (a digest or release tag).
  server_model  text NOT NULL CHECK (length(server_model) BETWEEN 1 AND 200),
  version       text NOT NULL CHECK (length(version) BETWEEN 1 AND 200),
  -- AIG-11: no model without its licence and a decision that commercial use is allowed.
  license       text NOT NULL CHECK (length(btrim(license)) BETWEEN 1 AND 120),
  license_url   text NOT NULL CHECK (license_url ~ '^https://'),
  commercial_ok boolean NOT NULL CHECK (commercial_ok),
  languages     text[] NOT NULL DEFAULT '{tr,en}',
  context_tokens integer NOT NULL CHECK (context_tokens BETWEEN 1024 AND 2000000),
  -- internal: our own model server (AI_BASE_URL); external: a provider outside, only with the tenant's consent.
  kind          text NOT NULL DEFAULT 'internal' CHECK (kind IN ('internal', 'external')),
  base_url      text CHECK (base_url IS NULL OR base_url ~ '^https?://'),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deprecated', 'disabled')),
  is_default    boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'internal' OR base_url IS NOT NULL)
);
CREATE UNIQUE INDEX ai_models_one_default ON ai_models ((true)) WHERE is_default;
CREATE TRIGGER ai_models_touch BEFORE UPDATE ON ai_models FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
-- Readable by every tenant (they pick from it); written only by the operator's definer functions below.
ALTER TABLE ai_models ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_models FORCE ROW LEVEL SECURITY;
CREATE POLICY ai_models_read ON ai_models FOR SELECT USING (true);
GRANT SELECT ON ai_models TO flexa_app;

-- Platform switches the operator sets (ai_enabled: the platform-wide AI kill switch).
CREATE TABLE platform_flags (
  key        text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_]{1,63}$'),
  value      jsonb NOT NULL,
  updated_by uuid REFERENCES users (id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO platform_flags (key, value) VALUES ('ai_enabled', 'true');
ALTER TABLE platform_flags ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_flags FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_flags_read ON platform_flags FOR SELECT USING (true);
GRANT SELECT ON platform_flags TO flexa_app;

-- The default model (ADR-0025): Qwen3, Apache 2.0. The CPU size serves development and low volume; production runs
-- the 8B on GPU (added by the operator with its pinned version).
INSERT INTO ai_models (key, name, server_model, version, license, license_url, commercial_ok, languages, context_tokens, kind, is_default)
VALUES ('qwen3-1.7b', 'Qwen3 1.7B', 'qwen3:1.7b', 'qwen3:1.7b', 'Apache-2.0', 'https://www.apache.org/licenses/LICENSE-2.0', true, '{tr,en}', 32768, 'internal', true);

-- Operator writes go through definer functions (the app role only reads these tables).
CREATE FUNCTION app.operator_set_ai_flag(p_enabled boolean, p_by uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  INSERT INTO platform_flags (key, value, updated_by, updated_at) VALUES ('ai_enabled', to_jsonb(p_enabled), p_by, now())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()
$$;
REVOKE ALL ON FUNCTION app.operator_set_ai_flag(boolean, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.operator_set_ai_flag(boolean, uuid) TO flexa_app;

CREATE FUNCTION app.operator_upsert_ai_model(p jsonb) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  rid uuid;
BEGIN
  IF COALESCE((p ->> 'is_default')::boolean, false) THEN UPDATE ai_models SET is_default = false WHERE is_default; END IF;
  INSERT INTO ai_models (key, name, server_model, version, license, license_url, commercial_ok, languages, context_tokens, kind, base_url, status, is_default)
  VALUES (p ->> 'key', p ->> 'name', p ->> 'server_model', p ->> 'version', p ->> 'license', p ->> 'license_url', (p ->> 'commercial_ok')::boolean,
    ARRAY(SELECT jsonb_array_elements_text(p -> 'languages')), (p ->> 'context_tokens')::int, p ->> 'kind', p ->> 'base_url', p ->> 'status', COALESCE((p ->> 'is_default')::boolean, false))
  ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name, server_model = EXCLUDED.server_model, version = EXCLUDED.version, license = EXCLUDED.license,
    license_url = EXCLUDED.license_url, commercial_ok = EXCLUDED.commercial_ok, languages = EXCLUDED.languages, context_tokens = EXCLUDED.context_tokens,
    kind = EXCLUDED.kind, base_url = EXCLUDED.base_url, status = EXCLUDED.status, is_default = EXCLUDED.is_default
  RETURNING id INTO rid;
  RETURN rid;
END $$;
REVOKE ALL ON FUNCTION app.operator_upsert_ai_model(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.operator_upsert_ai_model(jsonb) TO flexa_app;

-- ------------------------------------------------------------------------------------------- tenant
-- Workspace terms the assistant should know (AIP-04); pipeline stage names, outcome codes and segment names come from
-- the configuration as well.
CREATE TABLE ai_glossary (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  term       text NOT NULL CHECK (length(btrim(term)) BETWEEN 1 AND 80),
  meaning    text NOT NULL CHECK (length(btrim(meaning)) BETWEEN 1 AND 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX ai_glossary_term ON ai_glossary (tenant_id, lower(term));

-- What each AI request was, never what it said (AIG-05, AIG-06): who, which feature, which model, the outcome, tokens,
-- time, the rights fingerprint it ran with and how many records it drew on.
CREATE TABLE ai_requests (
  id             uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id      uuid NOT NULL REFERENCES tenants (id),
  user_id        uuid,
  feature        text NOT NULL CHECK (feature ~ '^[a-z][a-z_]{1,39}$'),
  model_key      text,
  model_version  text,
  status         text NOT NULL CHECK (status IN ('ok', 'fallback', 'rejected', 'error', 'blocked')),
  -- Why there is no narrative: disabled, quota, unavailable, timeout, rejected (validation), …
  reason         text CHECK (reason ~ '^[a-z_]{1,40}$'),
  prompt_tokens  integer NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
  completion_tokens integer NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
  latency_ms     integer CHECK (latency_ms >= 0),
  authz_hash     text NOT NULL CHECK (length(authz_hash) BETWEEN 8 AND 128),
  source_count   integer NOT NULL DEFAULT 0 CHECK (source_count >= 0),
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- No foreign key to memberships: the rows are immutable evidence (like the audit log) and go with their tenant.
  UNIQUE (tenant_id, id)
);
CREATE INDEX ai_requests_tenant ON ai_requests (tenant_id, created_at DESC);
CREATE INDEX ai_requests_user ON ai_requests (tenant_id, user_id, created_at DESC);
CREATE TRIGGER ai_requests_immutable BEFORE UPDATE ON ai_requests FOR EACH STATEMENT EXECUTE FUNCTION app.forbid_mutation();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_glossary', 'ai_requests'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I AS RESTRICTIVE USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id())', t);
    EXECUTE format('CREATE POLICY tenant_access ON %I USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_glossary TO flexa_app;
GRANT SELECT, INSERT ON ai_requests TO flexa_app;
