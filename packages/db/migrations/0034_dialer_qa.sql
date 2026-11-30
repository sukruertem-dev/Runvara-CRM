-- P11d (docs/p11-plan.md §24–27): dialer campaigns over the P10 dialer lists (CC-15) and call quality (CC-17).

-- Calls a campaign placed are ordinary calls with their own source.
ALTER TABLE calls DROP CONSTRAINT calls_source_check;
ALTER TABLE calls ADD CONSTRAINT calls_source_check CHECK (source IN ('webhook', 'click_to_call', 'manual', 'reconciliation', 'dialer'));

-- ------------------------------------------------------------------------------------------- campaigns
CREATE TABLE dialer_campaigns (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  list_id       uuid NOT NULL,
  -- The list's segment and team, copied: RLS on the segment, and a Manager's scope on the team.
  segment       segment NOT NULL,
  team_id       uuid,
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  mode          text NOT NULL CHECK (mode IN ('preview', 'progressive')),
  agent_ids     uuid[] NOT NULL CHECK (cardinality(agent_ids) BETWEEN 1 AND 200),
  max_attempts  smallint NOT NULL CHECK (max_attempts BETWEEN 1 AND 10),
  -- Minutes until the next attempt after a busy line, no answer, or a failed call.
  retry         jsonb NOT NULL CHECK (jsonb_typeof(retry) = 'object'),
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'paused', 'finished')),
  started_at    timestamptz,
  finished_at   timestamptz,
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  version       integer NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name),
  FOREIGN KEY (tenant_id, list_id) REFERENCES dialer_lists (tenant_id, id),
  FOREIGN KEY (tenant_id, team_id) REFERENCES teams (tenant_id, id) ON DELETE SET NULL (team_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX dialer_campaigns_running ON dialer_campaigns (tenant_id) WHERE status = 'running';
CREATE TRIGGER dialer_campaigns_touch BEFORE UPDATE ON dialer_campaigns FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- One row per contact of a campaign: where it stands, how many times it was tried, when it may be tried again.
CREATE TABLE dialer_entries (
  id             uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id      uuid NOT NULL REFERENCES tenants (id),
  campaign_id    uuid NOT NULL,
  contact_id     uuid NOT NULL,
  phone          text NOT NULL CHECK (phone ~ '^\+[1-9][0-9]{6,14}$'),
  segment        segment NOT NULL,
  -- pending: waiting (next_at); reserved: an agent has it on screen (preview); calling: a call is out;
  -- done: answered; failed: attempts used up; skipped: never to be called (skip_reason).
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'reserved', 'calling', 'done', 'failed', 'skipped')),
  attempts       smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_at        timestamptz NOT NULL DEFAULT now(),
  reserved_by    uuid,
  reserved_until timestamptz,
  call_id        uuid,
  last_outcome   text CHECK (last_outcome IN ('answered', 'busy', 'no_answer', 'failed', 'canceled')),
  skip_reason    text CHECK (skip_reason IN ('dnc', 'no_consent', 'agent', 'no_phone')),
  done_by        uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (campaign_id, contact_id),
  CHECK ((status = 'skipped') = (skip_reason IS NOT NULL)),
  FOREIGN KEY (tenant_id, campaign_id) REFERENCES dialer_campaigns (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX dialer_entries_queue ON dialer_entries (campaign_id, next_at, id) WHERE status = 'pending';
CREATE INDEX dialer_entries_open ON dialer_entries (campaign_id) WHERE status IN ('reserved', 'calling');
CREATE INDEX dialer_entries_call ON dialer_entries (tenant_id, call_id) WHERE call_id IS NOT NULL;

-- Every attempt's call keeps the contact row it was for (the campaign report counts all attempts, not the last).
ALTER TABLE calls ADD COLUMN dialer_entry_id uuid;
ALTER TABLE calls ADD CONSTRAINT calls_dialer_entry_fk FOREIGN KEY (tenant_id, dialer_entry_id) REFERENCES dialer_entries (tenant_id, id) ON DELETE SET NULL (dialer_entry_id);
CREATE INDEX calls_dialer_entry ON calls (tenant_id, dialer_entry_id) WHERE dialer_entry_id IS NOT NULL;
CREATE TRIGGER dialer_entries_touch BEFORE UPDATE ON dialer_entries FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- Campaigns the pacing job looks at, in every tenant: running ones, and paused or finished ones with a call still out or
-- a contact still held (their results are recorded all the same). The job then works inside each tenant and places new
-- calls only for running campaigns of tenants whose dialer is on.
CREATE FUNCTION app.running_dialer_campaigns() RETURNS TABLE (tenant_id uuid, campaign_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT c.tenant_id, c.id FROM dialer_campaigns c JOIN tenants t ON t.id = c.tenant_id
  WHERE t.status IN ('trial', 'active')
    AND (c.status = 'running' OR EXISTS (SELECT 1 FROM dialer_entries e WHERE e.campaign_id = c.id AND e.status IN ('reserved', 'calling')))
  ORDER BY c.started_at, c.id
$$;
REVOKE ALL ON FUNCTION app.running_dialer_campaigns() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.running_dialer_campaigns() TO flexa_app;

-- ------------------------------------------------------------------------------------------- quality
CREATE TABLE qa_forms (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  active      boolean NOT NULL DEFAULT true,
  version     integer NOT NULL DEFAULT 1,
  created_by  uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER qa_forms_touch BEFORE UPDATE ON qa_forms FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- Each change of a form is a new version; an evaluation keeps the version it was scored with.
CREATE TABLE qa_form_versions (
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  form_id    uuid NOT NULL,
  version    integer NOT NULL,
  -- [{title, criteria: [{key, label, weight, type, max, critical}]}]
  sections   jsonb NOT NULL CHECK (jsonb_typeof(sections) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, form_id, version),
  FOREIGN KEY (tenant_id, form_id) REFERENCES qa_forms (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE qa_evaluations (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id),
  call_id          uuid NOT NULL,
  agent_user_id    uuid NOT NULL,
  form_id          uuid NOT NULL,
  form_version     integer NOT NULL,
  evaluator_id     uuid NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'acknowledged')),
  -- {criterionKey: value}
  answers          jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(answers) = 'object'),
  score            numeric(5, 2) CHECK (score BETWEEN 0 AND 100),
  critical_failed  boolean NOT NULL DEFAULT false,
  coaching_note    jsonb,
  coaching_html    text,
  agent_response   text CHECK (length(agent_response) <= 4000),
  completed_at     timestamptz,
  acknowledged_at  timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, call_id, form_id),
  CHECK ((status = 'pending') = (completed_at IS NULL)),
  FOREIGN KEY (tenant_id, call_id) REFERENCES calls (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, form_id, form_version) REFERENCES qa_form_versions (tenant_id, form_id, version),
  FOREIGN KEY (tenant_id, agent_user_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, evaluator_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX qa_evaluations_agent ON qa_evaluations (tenant_id, agent_user_id, created_at DESC);
CREATE INDEX qa_evaluations_evaluator ON qa_evaluations (tenant_id, evaluator_id, status);
CREATE TRIGGER qa_evaluations_touch BEFORE UPDATE ON qa_evaluations FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['dialer_campaigns', 'dialer_entries', 'qa_forms', 'qa_form_versions', 'qa_evaluations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I AS RESTRICTIVE USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id())', t);
    EXECUTE format('CREATE POLICY tenant_access ON %I USING (true) WITH CHECK (true)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO flexa_app', t);
  END LOOP;
END $$;
-- A campaign and its contacts are of one segment: nobody without it sees them.
CREATE POLICY segment_isolation ON dialer_campaigns AS RESTRICTIVE USING (segment = ANY (app.segments())) WITH CHECK (segment = ANY (app.segments()));
CREATE POLICY segment_isolation ON dialer_entries AS RESTRICTIVE USING (segment = ANY (app.segments())) WITH CHECK (segment = ANY (app.segments()));
