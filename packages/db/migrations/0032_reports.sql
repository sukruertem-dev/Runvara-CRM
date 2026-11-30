-- P11b (docs/p11-plan.md §7–12, ADR-0028): saved and scheduled reports, their deliveries, and the daily summary the
-- report engine answers wide-scope queries from.

CREATE TABLE saved_reports (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  owner_user_id uuid NOT NULL,
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  description   text NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
  -- A builder query ({kind: 'query', query}) or a ready report with its period ({kind: 'ready', key, period}).
  definition    jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  -- shared: every member with reports.view sees the definition; the data is always the viewer's own.
  visibility    text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'shared')),
  version       integer NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, owner_user_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX saved_reports_list ON saved_reports (tenant_id, owner_user_id, updated_at DESC);
CREATE INDEX saved_reports_shared ON saved_reports (tenant_id, updated_at DESC) WHERE visibility = 'shared';
CREATE TRIGGER saved_reports_touch BEFORE UPDATE ON saved_reports FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- At most one schedule per saved report; each recipient receives the report computed with their own rights.
CREATE TABLE report_schedules (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  report_id    uuid NOT NULL,
  created_by   uuid NOT NULL,
  frequency    text NOT NULL CHECK (frequency IN ('daily', 'weekly', 'monthly')),
  hour         smallint NOT NULL CHECK (hour BETWEEN 0 AND 23),
  -- ISO weekday (1 = Monday) for weekly, day of month for monthly (up to 28: every month has it).
  weekday      smallint CHECK (weekday BETWEEN 1 AND 7),
  day_of_month smallint CHECK (day_of_month BETWEEN 1 AND 28),
  timezone     text NOT NULL CHECK (length(timezone) BETWEEN 1 AND 64),
  recipients   uuid[] NOT NULL CHECK (cardinality(recipients) BETWEEN 1 AND 20),
  format       text NOT NULL DEFAULT 'summary' CHECK (format IN ('summary', 'csv')),
  active       boolean NOT NULL DEFAULT true,
  next_run_at  timestamptz NOT NULL,
  last_run_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, report_id),
  CHECK ((frequency = 'weekly') = (weekday IS NOT NULL)),
  CHECK ((frequency = 'monthly') = (day_of_month IS NOT NULL)),
  FOREIGN KEY (tenant_id, report_id) REFERENCES saved_reports (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX report_schedules_due ON report_schedules (next_run_at) WHERE active;
CREATE TRIGGER report_schedules_touch BEFORE UPDATE ON report_schedules FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- What each scheduled run did for each recipient (sent, or skipped and why).
CREATE TABLE report_deliveries (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  schedule_id  uuid NOT NULL,
  report_id    uuid NOT NULL,
  recipient_id uuid NOT NULL,
  run_at       timestamptz NOT NULL,
  status       text NOT NULL CHECK (status IN ('sent', 'skipped', 'failed')),
  reason       text CHECK (length(reason) <= 200),
  rows         integer NOT NULL DEFAULT 0,
  attached     boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, schedule_id, run_at, recipient_id),
  FOREIGN KEY (tenant_id, schedule_id) REFERENCES report_schedules (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX report_deliveries_report ON report_deliveries (tenant_id, report_id, created_at DESC);

-- Additive parts of the report measures per data set, day (tenant time zone), segment and report owner (ADR-0028 §2).
-- An ordinary table under RLS (a materialized view would show every row to every reader).
CREATE TABLE report_daily (
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  dataset       text NOT NULL CHECK (dataset ~ '^[a-z][a-z_]{1,39}$'),
  day           date NOT NULL,
  segment       segment,
  owner_user_id uuid,
  parts         jsonb NOT NULL CHECK (jsonb_typeof(parts) = 'object')
);
CREATE UNIQUE INDEX report_daily_key ON report_daily (tenant_id, dataset, day, segment, owner_user_id) NULLS NOT DISTINCT;

-- How far each data set's summary is: rows changed after `watermark` are folded in by the next refresh.
CREATE TABLE report_refresh_state (
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  dataset      text NOT NULL,
  -- The summary definition the rows were computed with; a new one rebuilds the data set.
  definition   text NOT NULL,
  watermark    timestamptz NOT NULL,
  refreshed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, dataset)
);

-- The incremental refresh finds changed rows by their update time.
CREATE INDEX tasks_updated ON tasks (tenant_id, updated_at);
CREATE INDEX cases_updated ON cases (tenant_id, updated_at);
CREATE INDEX opportunities_updated ON opportunities (tenant_id, updated_at);
CREATE INDEX orders_updated ON orders (tenant_id, updated_at);
CREATE INDEX calls_updated ON calls (tenant_id, updated_at);
-- Live report queries over a period by the data sets' main dates.
CREATE INDEX orders_b2c_created ON orders (tenant_id, created_at) WHERE segment = 'b2c';
CREATE INDEX calls_started ON calls (tenant_id, (COALESCE(ringing_at, created_at)));
CREATE INDEX opportunities_closed ON opportunities (tenant_id, closed_at) WHERE deleted_at IS NULL AND closed_at IS NOT NULL;

-- An amount in the tenant's currency at the rate of the given day (C5): the latest rate on or before that day, direct
-- or inverse. NULL when there is none (the report counts such rows as unconverted). Runs as the caller (RLS applies).
CREATE FUNCTION app.fx_to(p_amount numeric, p_from text, p_to text, p_on date) RETURNS numeric
LANGUAGE sql STABLE PARALLEL SAFE SET search_path = pg_catalog, public AS $$
  SELECT CASE WHEN p_amount IS NULL THEN NULL WHEN p_from = p_to THEN p_amount ELSE (
    SELECT p_amount * r.rate FROM (
      SELECT f.rate, f.valid_on, 0 AS inverse FROM fx_rates f WHERE f.base = p_from AND f.quote = p_to AND f.valid_on <= p_on
      UNION ALL
      SELECT 1 / f.rate, f.valid_on, 1 FROM fx_rates f WHERE f.base = p_to AND f.quote = p_from AND f.valid_on <= p_on AND f.rate > 0
      ORDER BY valid_on DESC, inverse LIMIT 1) r) END
$$;
GRANT EXECUTE ON FUNCTION app.fx_to(numeric, text, text, date) TO flexa_app;

-- Schedules due, of every tenant (the job claims each with a conditional update in the tenant's own transaction).
CREATE FUNCTION app.report_schedules_due(p_limit integer) RETURNS TABLE (tenant_id uuid, id uuid, next_run_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT s.tenant_id, s.id, s.next_run_at FROM report_schedules s
  JOIN tenants t ON t.id = s.tenant_id AND t.status IN ('trial', 'active')
  WHERE s.active AND s.next_run_at <= now() ORDER BY s.next_run_at LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION app.report_schedules_due(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.report_schedules_due(integer) TO flexa_app;

-- Tenants whose summary the refresh job keeps (the module is on).
CREATE FUNCTION app.reporting_tenants() RETURNS TABLE (tenant_id uuid, timezone text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT t.id, t.timezone FROM tenants t
  JOIN tenant_modules m ON m.tenant_id = t.id AND m.module_id = 'reporting_advanced' AND m.enabled
  WHERE t.status IN ('trial', 'active') ORDER BY t.id
$$;
REVOKE ALL ON FUNCTION app.reporting_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.reporting_tenants() TO flexa_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['saved_reports', 'report_schedules', 'report_deliveries', 'report_daily', 'report_refresh_state'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I AS RESTRICTIVE USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id())', t);
    EXECUTE format('CREATE POLICY tenant_access ON %I USING (true) WITH CHECK (true)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO flexa_app', t);
  END LOOP;
END $$;
-- A summary row of a segment is there only for whoever may see that segment (SEG-03); rows without one for everyone.
CREATE POLICY segment_isolation ON report_daily AS RESTRICTIVE USING (segment IS NULL OR segment = ANY (app.segments()))
  WITH CHECK (segment IS NULL OR segment = ANY (app.segments()));
