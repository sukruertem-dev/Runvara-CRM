-- P12c (docs/p12-plan.md §13–16): question history, feedback, saved and scheduled AI reports, and the AI part of a
-- member's erasure (AIG-08).

-- ------------------------------------------------------------------------------------------- question history
-- What the person asked and how it was answered (the read tool, the outcome, how many rows); never the answer text.
CREATE TABLE ai_query_history (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  user_id    uuid NOT NULL,
  question   text NOT NULL CHECK (length(btrim(question)) BETWEEN 1 AND 500),
  plan       jsonb,
  status     text NOT NULL CHECK (status IN ('answered', 'not_found', 'unsupported', 'rejected', 'fallback')),
  row_count  integer NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id) ON DELETE CASCADE
);
CREATE INDEX ai_query_history_user ON ai_query_history (tenant_id, user_id, created_at DESC);

-- ------------------------------------------------------------------------------------------- feedback
CREATE TABLE ai_feedback (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  user_id     uuid NOT NULL,
  feature     text NOT NULL CHECK (feature IN ('day', 'summary', 'report', 'query', 'notes')),
  target_id   uuid,
  rating      text NOT NULL CHECK (rating IN ('up', 'down')),
  reason      text CHECK (reason IN ('wrong', 'incomplete', 'irrelevant', 'unclear', 'other')),
  note        text CHECK (length(note) <= 500),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id) ON DELETE CASCADE
);
CREATE INDEX ai_feedback_tenant ON ai_feedback (tenant_id, created_at DESC);

-- ------------------------------------------------------------------------------------------- saved AI reports
-- A person report definition with a schedule; it runs with its owner's rights of that moment and is theirs (AIR-07).
CREATE TABLE ai_report_definitions (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id),
  owner_user_id   uuid NOT NULL,
  name            text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  subject_user_id uuid NOT NULL,
  period          text NOT NULL CHECK (period IN ('last7', 'last30', 'thisMonth', 'lastMonth')),
  scope           text[] NOT NULL CHECK (scope <@ ARRAY['tasks', 'notes', 'sales', 'calls'] AND cardinality(scope) >= 1),
  detail          text NOT NULL CHECK (detail IN ('brief', 'standard', 'detailed')),
  frequency       text NOT NULL CHECK (frequency IN ('weekly', 'monthly')),
  hour            smallint NOT NULL CHECK (hour BETWEEN 0 AND 23),
  weekday         smallint CHECK (weekday BETWEEN 1 AND 7),
  day_of_month    smallint CHECK (day_of_month BETWEEN 1 AND 28),
  timezone        text NOT NULL CHECK (length(timezone) BETWEEN 1 AND 64),
  active          boolean NOT NULL DEFAULT true,
  next_run_at     timestamptz NOT NULL,
  last_run_at     timestamptz,
  last_status     text CHECK (last_status IN ('generated', 'skipped')),
  last_reason     text CHECK (length(last_reason) <= 200),
  last_run_id     uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((frequency = 'weekly') = (weekday IS NOT NULL)),
  CHECK ((frequency = 'monthly') = (day_of_month IS NOT NULL)),
  FOREIGN KEY (tenant_id, owner_user_id) REFERENCES memberships (tenant_id, user_id) ON DELETE CASCADE
);
CREATE INDEX ai_report_definitions_due ON ai_report_definitions (next_run_at) WHERE active;
CREATE TRIGGER ai_report_definitions_touch BEFORE UPDATE ON ai_report_definitions FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_query_history', 'ai_feedback', 'ai_report_definitions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I AS RESTRICTIVE USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id())', t);
  END LOOP;
END $$;
-- History and definitions are their owner's; feedback is written by its author and read by whoever reads AI usage
-- (the service checks ai_assistant.audit.read; counts only, never another person's note).
CREATE POLICY owner_only ON ai_query_history USING (user_id = app.user_id()) WITH CHECK (user_id = app.user_id());
CREATE POLICY owner_only ON ai_report_definitions USING (owner_user_id = app.user_id()) WITH CHECK (owner_user_id = app.user_id());
CREATE POLICY tenant_reads ON ai_feedback FOR SELECT USING (true);
CREATE POLICY author_writes ON ai_feedback FOR INSERT WITH CHECK (user_id = app.user_id());
GRANT SELECT, INSERT, DELETE ON ai_query_history TO flexa_app;
GRANT SELECT, INSERT ON ai_feedback TO flexa_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_report_definitions TO flexa_app;

-- Saved reports whose time has come.
CREATE FUNCTION app.ai_report_definitions_due(p_limit integer) RETURNS TABLE (tenant_id uuid, id uuid, owner_user_id uuid, next_run_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT d.tenant_id, d.id, d.owner_user_id, d.next_run_at FROM ai_report_definitions d
  JOIN tenants t ON t.id = d.tenant_id AND t.status IN ('trial', 'active')
  -- A suspended or departed owner's definitions wait: they never fill the batch for everyone else.
  JOIN memberships m ON m.tenant_id = d.tenant_id AND m.user_id = d.owner_user_id AND m.status = 'active'
  WHERE d.active AND d.next_run_at <= now() ORDER BY d.next_run_at LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION app.ai_report_definitions_due(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ai_report_definitions_due(integer) TO flexa_app;

-- Question history past the workspace's retention (AIQ-04), every person's: the daily job runs without a person.
CREATE FUNCTION app.purge_ai_query_history(p_days integer) RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  WITH gone AS (DELETE FROM ai_query_history WHERE tenant_id = app.tenant_id() AND created_at < now() - make_interval(days => p_days) RETURNING 1)
  SELECT count(*)::int FROM gone
$$;
REVOKE ALL ON FUNCTION app.purge_ai_query_history(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.purge_ai_query_history(integer) TO flexa_app;

-- ------------------------------------------------------------------------------------------- erasure (AIG-08)
-- A member's AI data in the current tenant: their summaries, the reports they made and those about them, their saved
-- reports and those about them, their questions, their feedback notes, and the transparency entries about them. The
-- request metadata (ai_requests) stays under the pseudonymous id, like the audit trail.
CREATE FUNCTION app.erase_member_ai(p_user uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  tid uuid := app.tenant_id();
  out jsonb := '{}';
  n bigint;
BEGIN
  IF tid IS NULL THEN RAISE EXCEPTION 'no tenant'; END IF;
  DELETE FROM ai_summaries WHERE tenant_id = tid AND user_id = p_user; GET DIAGNOSTICS n = ROW_COUNT; out := out || jsonb_build_object('summaries', n);
  DELETE FROM ai_report_runs WHERE tenant_id = tid AND (requested_by = p_user OR subject_user_id = p_user); GET DIAGNOSTICS n = ROW_COUNT; out := out || jsonb_build_object('reports', n);
  DELETE FROM ai_report_definitions WHERE tenant_id = tid AND (owner_user_id = p_user OR subject_user_id = p_user); GET DIAGNOSTICS n = ROW_COUNT; out := out || jsonb_build_object('definitions', n);
  DELETE FROM ai_query_history WHERE tenant_id = tid AND user_id = p_user; GET DIAGNOSTICS n = ROW_COUNT; out := out || jsonb_build_object('questions', n);
  DELETE FROM ai_feedback WHERE tenant_id = tid AND user_id = p_user; GET DIAGNOSTICS n = ROW_COUNT; out := out || jsonb_build_object('feedback', n);
  DELETE FROM ai_transparency_log WHERE tenant_id = tid AND subject_user_id = p_user; GET DIAGNOSTICS n = ROW_COUNT; out := out || jsonb_build_object('transparency', n);
  RETURN out;
END $$;
REVOKE ALL ON FUNCTION app.erase_member_ai(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.erase_member_ai(uuid) TO flexa_app;
