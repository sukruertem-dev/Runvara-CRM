-- P12b (docs/p12-plan.md §9–10): the daily summary, the person report and its transparency log. A summary and a report
-- are kept because the person asked for them (AIS-10: once a day; AIR-11: versioned); the request log stays metadata
-- only (ai_requests, AIG-05).

-- ------------------------------------------------------------------------------------------- daily summary
-- One per person and local day. `authz_hash` is the rights fingerprint it was built with: under other rights it is
-- built again (AIS-10). `scheduled_at`: the scheduled delivery of that day happened (notification, e-mail).
CREATE TABLE ai_summaries (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  user_id      uuid NOT NULL,
  day          date NOT NULL,
  template     text NOT NULL CHECK (template IN ('personal', 'sales', 'agent', 'manager', 'admin')),
  content      jsonb NOT NULL,
  authz_hash   text NOT NULL CHECK (length(authz_hash) BETWEEN 8 AND 128),
  scheduled_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, user_id, day),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id) ON DELETE CASCADE
);
CREATE TRIGGER ai_summaries_touch BEFORE UPDATE ON ai_summaries FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- ------------------------------------------------------------------------------------------- person report
-- Every generation is a version of its report (`report_id`); regenerating with the same parameters adds one (AIR-11).
-- A run is the requester's: it holds what their rights allowed at that moment.
CREATE TABLE ai_report_runs (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id),
  report_id       uuid NOT NULL,
  version         integer NOT NULL CHECK (version >= 1),
  requested_by    uuid NOT NULL,
  subject_user_id uuid NOT NULL,
  period_from     date NOT NULL,
  period_until    date NOT NULL CHECK (period_until >= period_from),
  scope           text[] NOT NULL CHECK (scope <@ ARRAY['tasks', 'notes', 'sales', 'calls'] AND cardinality(scope) >= 1),
  detail          text NOT NULL CHECK (detail IN ('brief', 'standard', 'detailed')),
  authz_hash      text NOT NULL CHECK (length(authz_hash) BETWEEN 8 AND 128),
  model_key       text,
  model_version   text,
  content         jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, report_id, version),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES memberships (tenant_id, user_id) ON DELETE CASCADE
);
CREATE INDEX ai_report_runs_requester ON ai_report_runs (tenant_id, requested_by, created_at DESC);
CREATE TRIGGER ai_report_runs_immutable BEFORE UPDATE ON ai_report_runs FOR EACH STATEMENT EXECUTE FUNCTION app.forbid_mutation();

-- Who produced a report about whom, when, for which period and scope (AIR-09); never its content. Kept when the
-- requester leaves or the run is gone: the person it is about may still read it.
CREATE TABLE ai_transparency_log (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id),
  subject_user_id uuid NOT NULL,
  requested_by    uuid NOT NULL,
  run_id          uuid NOT NULL,
  period_from     date NOT NULL,
  period_until    date NOT NULL,
  scope           text[] NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX ai_transparency_subject ON ai_transparency_log (tenant_id, subject_user_id, created_at DESC);
CREATE TRIGGER ai_transparency_immutable BEFORE UPDATE ON ai_transparency_log FOR EACH STATEMENT EXECUTE FUNCTION app.forbid_mutation();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_summaries', 'ai_report_runs', 'ai_transparency_log'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I AS RESTRICTIVE USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id())', t);
  END LOOP;
END $$;
-- A summary is its owner's alone; a report run is its requester's; a transparency entry is read by the person it is
-- about and written by the requester (the database holds this line too, not only the service).
CREATE POLICY owner_only ON ai_summaries USING (user_id = app.user_id()) WITH CHECK (user_id = app.user_id());
CREATE POLICY requester_only ON ai_report_runs USING (requested_by = app.user_id()) WITH CHECK (requested_by = app.user_id());
CREATE POLICY subject_reads ON ai_transparency_log FOR SELECT USING (subject_user_id = app.user_id());
CREATE POLICY requester_writes ON ai_transparency_log FOR INSERT WITH CHECK (requested_by = app.user_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_summaries TO flexa_app;
GRANT SELECT, INSERT ON ai_report_runs, ai_transparency_log TO flexa_app;

-- ------------------------------------------------------------------------------------------- notifications
-- The summary is a notification kind of its own (AIS-07, G6): the person picks its channels like any other.
ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN ('mention', 'assigned', 'automation', 'approval', 'ai_summary'));
ALTER TABLE notification_preferences DROP CONSTRAINT notification_preferences_kind_check;
ALTER TABLE notification_preferences ADD CONSTRAINT notification_preferences_kind_check CHECK (kind IN ('mention', 'assigned', 'automation', 'approval', 'ai_summary'));

-- ------------------------------------------------------------------------------------------- scheduling
-- People whose scheduled summary is due (AIS-06): the module on, AI on for the platform and the workspace with the
-- summary feature, the person's own setting on, their local time past the chosen time, and no delivery yet for their
-- local day. The defaults below are the registry's (`ai_assistant.settings`, `ai_assistant.summary`, `locale`).
CREATE FUNCTION app.ai_summaries_due(p_limit integer) RETURNS TABLE (tenant_id uuid, user_id uuid, day date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  WITH layer AS (
    SELECT h.tenant_id, h.scope_type, h.scope_id, h.key, s.value FROM tenant_settings_head h
    JOIN tenant_settings s USING (tenant_id, scope_type, scope_id, key, version)
    WHERE h.key IN ('ai_assistant.settings', 'ai_assistant.summary', 'locale')
  ), people AS (
    SELECT m.tenant_id, m.user_id,
      '{"enabled": true, "time": "08:30"}'::jsonb
        || COALESCE((SELECT l.value FROM layer l WHERE l.tenant_id = m.tenant_id AND l.scope_type = 'tenant' AND l.key = 'ai_assistant.summary'), '{}')
        || COALESCE((SELECT l.value FROM layer l WHERE l.tenant_id = m.tenant_id AND l.scope_type = 'user' AND l.scope_id = m.user_id AND l.key = 'ai_assistant.summary'), '{}') AS summary,
      '{"enabled": false, "features": ["day", "summary", "report", "query", "notes"]}'::jsonb
        || COALESCE((SELECT l.value FROM layer l WHERE l.tenant_id = m.tenant_id AND l.scope_type = 'tenant' AND l.key = 'ai_assistant.settings'), '{}') AS ai,
      COALESCE((SELECT l.value ->> 'timezone' FROM layer l WHERE l.tenant_id = m.tenant_id AND l.scope_type = 'user' AND l.scope_id = m.user_id AND l.key = 'locale'), tn.timezone) AS tz
    FROM memberships m JOIN tenants tn ON tn.id = m.tenant_id
    WHERE m.status = 'active' AND tn.status IN ('trial', 'active')
      AND EXISTS (SELECT 1 FROM tenant_modules x WHERE x.tenant_id = m.tenant_id AND x.module_id = 'ai_assistant' AND x.enabled)
      AND COALESCE((SELECT f.value FROM platform_flags f WHERE f.key = 'ai_enabled'), 'true'::jsonb) <> 'false'::jsonb
  )
  SELECT p.tenant_id, p.user_id, (now() AT TIME ZONE p.tz)::date FROM people p
  WHERE (p.summary ->> 'enabled')::boolean AND (p.ai ->> 'enabled')::boolean AND p.ai -> 'features' ? 'summary'
    AND (now() AT TIME ZONE p.tz)::time >= (p.summary ->> 'time')::time
    AND NOT EXISTS (SELECT 1 FROM ai_summaries s WHERE s.tenant_id = p.tenant_id AND s.user_id = p.user_id
                      AND s.day = (now() AT TIME ZONE p.tz)::date AND s.scheduled_at IS NOT NULL)
  ORDER BY p.tenant_id, p.user_id LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION app.ai_summaries_due(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ai_summaries_due(integer) TO flexa_app;
