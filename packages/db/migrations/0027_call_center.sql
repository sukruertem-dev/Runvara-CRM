-- P10b (docs/p10-plan.md §8–15): wrap-up and disposition, agent state, callbacks, call recordings (encrypted, signed
-- listening, PCI pause, retention), live monitoring, CDR reconciliation and the manual mode when the PBX is unreachable.

-- ------------------------------------------------------------------ wrap-up (CC-08, CC-09)
ALTER TABLE calls
  ADD COLUMN disposition_code text CHECK (disposition_code ~ '^[a-z][a-z0-9_]{0,39}$'),
  -- The wrap-up note (ProseMirror JSON, rendered on the server like a comment; mentions notify, MEN-08).
  ADD COLUMN wrap_note       jsonb,
  ADD COLUMN wrap_note_html  text CHECK (length(wrap_note_html) <= 40000),
  ADD COLUMN wrap_note_text  text CHECK (length(wrap_note_text) <= 10000),
  ADD COLUMN wrapped_at      timestamptz,
  ADD COLUMN wrapped_by      uuid,
  -- Set when a provider CDR confirmed or completed the call (CC-21).
  ADD COLUMN reconciled_at   timestamptz;
ALTER TABLE calls DROP CONSTRAINT calls_source_check;
ALTER TABLE calls ADD CONSTRAINT calls_source_check CHECK (source IN ('webhook', 'click_to_call', 'manual', 'reconciliation'));
ALTER TABLE calls ADD CONSTRAINT calls_wrapped CHECK ((wrapped_at IS NULL) = (disposition_code IS NULL));
CREATE INDEX calls_manual ON calls (tenant_id, provider_id, ringing_at) WHERE source = 'manual' AND reconciled_at IS NULL;

ALTER TABLE mentions DROP CONSTRAINT mentions_source_type_check;
ALTER TABLE mentions ADD CONSTRAINT mentions_source_type_check CHECK (source_type IN ('comment', 'note', 'description', 'quote', 'call_note'));

-- ------------------------------------------------------------------ agent state (CC-10)
CREATE TABLE agent_states (
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  user_id    uuid NOT NULL,
  state      text NOT NULL CHECK (state IN ('offline', 'ready', 'on_call', 'wrap_up', 'break')),
  reason     text CHECK (length(reason) BETWEEN 1 AND 80),
  since      timestamptz NOT NULL DEFAULT now(),
  call_id    uuid,
  version    integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, user_id),
  CHECK ((state = 'break') = (reason IS NOT NULL)),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id) ON DELETE CASCADE
);
CREATE TABLE agent_state_history (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  user_id    uuid NOT NULL,
  state      text NOT NULL CHECK (state IN ('offline', 'ready', 'on_call', 'wrap_up', 'break')),
  reason     text CHECK (length(reason) BETWEEN 1 AND 80),
  -- Who moved it: the agent, a call (answer, end, wrap-up), the PBX, or the wrap-up timer.
  source     text NOT NULL CHECK (source IN ('manual', 'call', 'provider', 'system')),
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at   timestamptz,
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id) ON DELETE CASCADE
);
CREATE INDEX agent_state_history_user ON agent_state_history (tenant_id, user_id, started_at DESC);

-- ------------------------------------------------------------------ callbacks (CC-11)
CREATE TABLE callbacks (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  call_id       uuid,
  related_type  text CHECK (related_type IN ('contact', 'account', 'lead')),
  related_id    uuid,
  number        text NOT NULL CHECK (number ~ '^\+[1-9][0-9]{6,14}$'),
  -- No owner = in the queue: any agent of the workspace may take it.
  owner_user_id uuid,
  queue_id      uuid,
  due_at        timestamptz NOT NULL,
  note          text CHECK (length(note) <= 2000),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'canceled')),
  reminded_at   timestamptz,
  queued_at     timestamptz,
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  done_at       timestamptz,
  done_by       uuid,
  version       integer NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, id),
  CHECK ((related_type IS NULL) = (related_id IS NULL)),
  CHECK ((status = 'pending') = (done_at IS NULL)),
  FOREIGN KEY (tenant_id, call_id) REFERENCES calls (tenant_id, id),
  FOREIGN KEY (tenant_id, owner_user_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, queue_id) REFERENCES telephony_queues (tenant_id, id) ON DELETE SET NULL (queue_id),
  FOREIGN KEY (tenant_id, related_type, related_id) REFERENCES record_registry (tenant_id, record_type, record_id) ON DELETE CASCADE
);
CREATE INDEX callbacks_owner ON callbacks (tenant_id, owner_user_id, due_at) WHERE status = 'pending';
CREATE INDEX callbacks_due ON callbacks (due_at) WHERE status = 'pending' AND reminded_at IS NULL;

-- ------------------------------------------------------------------ recordings (CC-12)
CREATE TABLE call_recordings (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  -- Null until the call is known (a recording callback may come before the call's events); resolved on fetch.
  call_id       uuid,
  provider_id   uuid NOT NULL,
  provider_call_id text NOT NULL CHECK (length(provider_call_id) BETWEEN 1 AND 200),
  recording_ref text NOT NULL CHECK (length(recording_ref) BETWEEN 1 AND 200),
  duration_sec  integer CHECK (duration_sec >= 0),
  -- pending: to fetch from the PBX; stored: encrypted in object storage; deleted: past retention (the row stays as proof).
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'stored', 'failed', 'deleted')),
  storage_key   text,
  size_bytes    bigint CHECK (size_bytes >= 0),
  mime          text CHECK (mime ~ '^audio/[a-z0-9.+-]+$'),
  key_version   integer,
  attempts      integer NOT NULL DEFAULT 0,
  error         text CHECK (length(error) <= 500),
  stored_at     timestamptz,
  delete_after  timestamptz,
  deleted_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, provider_id, recording_ref),
  CHECK ((status = 'stored') = (storage_key IS NOT NULL AND stored_at IS NOT NULL)),
  CHECK (status <> 'stored' OR call_id IS NOT NULL),
  FOREIGN KEY (tenant_id, call_id) REFERENCES calls (tenant_id, id),
  FOREIGN KEY (tenant_id, provider_id) REFERENCES telephony_providers (tenant_id, id)
);
CREATE INDEX call_recordings_call ON call_recordings (tenant_id, call_id);
CREATE INDEX call_recordings_due ON call_recordings (created_at) WHERE status = 'pending';
CREATE INDEX call_recordings_expiry ON call_recordings (delete_after) WHERE status = 'stored';

-- PCI: the stretches of a call the recording was paused for (card details are not recorded).
CREATE TABLE recording_pauses (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  call_id    uuid NOT NULL,
  paused_by  uuid NOT NULL,
  paused_at  timestamptz NOT NULL DEFAULT now(),
  resumed_at timestamptz,
  FOREIGN KEY (tenant_id, call_id) REFERENCES calls (tenant_id, id)
);
CREATE UNIQUE INDEX recording_pauses_open ON recording_pauses (tenant_id, call_id) WHERE resumed_at IS NULL;

-- ------------------------------------------------------------------ live monitoring (CC-13)
CREATE TABLE call_monitor_sessions (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  call_id       uuid NOT NULL,
  supervisor_id uuid NOT NULL,
  mode          text NOT NULL CHECK (mode IN ('listen', 'whisper', 'barge')),
  started_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, call_id) REFERENCES calls (tenant_id, id)
);
CREATE INDEX call_monitor_sessions_call ON call_monitor_sessions (tenant_id, call_id);

-- ------------------------------------------------------------------ connection and reconciliation (CC-21)
ALTER TABLE telephony_providers
  ADD COLUMN connection_status     text NOT NULL DEFAULT 'connected' CHECK (connection_status IN ('connected', 'lost')),
  ADD COLUMN connection_changed_at timestamptz,
  ADD COLUMN last_reconciled_at    timestamptz;

CREATE TABLE telephony_reconciliations (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id       uuid NOT NULL REFERENCES tenants (id),
  provider_id     uuid NOT NULL,
  trigger         text NOT NULL CHECK (trigger IN ('schedule', 'reconnect', 'manual')),
  window_from     timestamptz NOT NULL,
  window_to       timestamptz NOT NULL,
  ran_at          timestamptz NOT NULL DEFAULT now(),
  cdr_count       integer NOT NULL DEFAULT 0,
  created_calls   integer NOT NULL DEFAULT 0,
  completed_calls integer NOT NULL DEFAULT 0,
  merged_manual   integer NOT NULL DEFAULT 0,
  -- Calls whose figures differ from the CDR by more than 5 s (reported; events stay the source of truth).
  mismatches      jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(mismatches) = 'array'),
  error           text CHECK (length(error) <= 500),
  FOREIGN KEY (tenant_id, provider_id) REFERENCES telephony_providers (tenant_id, id)
);
CREATE INDEX telephony_reconciliations_provider ON telephony_reconciliations (tenant_id, provider_id, ran_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_states', 'agent_state_history', 'callbacks', 'call_recordings', 'recording_pauses', 'call_monitor_sessions', 'telephony_reconciliations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I AS RESTRICTIVE USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id())', t);
    EXECUTE format('CREATE POLICY tenant_access ON %I USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON agent_states, agent_state_history, callbacks, call_recordings, recording_pauses TO flexa_app;
GRANT SELECT, INSERT ON call_monitor_sessions, telephony_reconciliations TO flexa_app;

-- ------------------------------------------------------------------ background scans (all tenants)
CREATE FUNCTION app.telephony_active_providers() RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT p.tenant_id, p.id FROM telephony_providers p JOIN tenant_modules m ON m.tenant_id = p.tenant_id AND m.module_id = 'call_center' AND m.enabled
  WHERE p.status = 'active' ORDER BY p.id
$$;
REVOKE ALL ON FUNCTION app.telephony_active_providers() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.telephony_active_providers() TO flexa_app;

CREATE FUNCTION app.due_callbacks(p_limit integer) RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT c.tenant_id, c.id FROM callbacks c WHERE c.status = 'pending' AND c.reminded_at IS NULL AND c.due_at <= now() ORDER BY c.due_at LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION app.due_callbacks(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_callbacks(integer) TO flexa_app;

-- Recordings to fetch (pending, fewer than 10 tries) or past their retention.
CREATE FUNCTION app.recordings_due(p_limit integer) RETURNS TABLE (tenant_id uuid, id uuid, action text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  (SELECT r.tenant_id, r.id, 'fetch' FROM call_recordings r WHERE r.status = 'pending' AND r.attempts < 10 ORDER BY r.created_at LIMIT p_limit)
  UNION ALL
  (SELECT r.tenant_id, r.id, 'expire' FROM call_recordings r WHERE r.status = 'stored' AND r.delete_after < now() ORDER BY r.delete_after LIMIT p_limit)
$$;
REVOKE ALL ON FUNCTION app.recordings_due(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.recordings_due(integer) TO flexa_app;

-- Agents still in wrap-up (the timer is per tenant, read from its settings).
CREATE FUNCTION app.agents_in_wrap_up(p_limit integer) RETURNS TABLE (tenant_id uuid, user_id uuid, since timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT s.tenant_id, s.user_id, s.since FROM agent_states s WHERE s.state = 'wrap_up' ORDER BY s.since LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION app.agents_in_wrap_up(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.agents_in_wrap_up(integer) TO flexa_app;
