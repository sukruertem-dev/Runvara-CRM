-- P10a (docs/p10-plan.md §2–6): telephony core. Providers and their secrets, DIDs (the only way an inbound call finds
-- its tenant, B1), agent extensions and queues, calls with their normalized events, the do-not-call list.

CREATE TABLE telephony_providers (
  id                   uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id            uuid NOT NULL REFERENCES tenants (id),
  kind                 text NOT NULL CHECK (kind IN ('webhook_ccaas', 'asterisk_ari')),
  name                 text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  base_url             text NOT NULL CHECK (base_url ~ '^https?://' AND length(base_url) <= 500),
  account_id           text NOT NULL CHECK (length(account_id) BETWEEN 1 AND 200),
  -- Encrypted with the tenant key (AAD `telephony:<id>:token` / `:secret`).
  api_token_enc        bytea NOT NULL,
  webhook_secret_enc   bytea NOT NULL,
  previous_secret_enc  bytea,
  previous_valid_until timestamptz,
  key_version          integer NOT NULL,
  ip_allowlist         text[] NOT NULL DEFAULT '{}' CHECK (cardinality(ip_allowlist) <= 50),
  status               text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  last_event_at        timestamptz,
  last_test_at         timestamptz,
  last_test_ok         boolean,
  last_test_error      text CHECK (length(last_test_error) <= 500),
  created_by           uuid NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  version              integer NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, id)
);

CREATE TABLE telephony_queues (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  provider_id uuid NOT NULL,
  queue_ref   text NOT NULL CHECK (length(queue_ref) BETWEEN 1 AND 80),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  team_id     uuid,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, provider_id, queue_ref),
  FOREIGN KEY (tenant_id, provider_id) REFERENCES telephony_providers (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, team_id) REFERENCES teams (tenant_id, id) ON DELETE SET NULL (team_id)
);

-- A DID belongs to one tenant in the whole system: inbound calls are routed by it before any tenant is known.
CREATE TABLE telephony_numbers (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  provider_id uuid NOT NULL,
  e164        text NOT NULL UNIQUE CHECK (e164 ~ '^\+[1-9][0-9]{6,14}$'),
  label       text NOT NULL DEFAULT '' CHECK (length(label) <= 120),
  queue_id    uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, provider_id) REFERENCES telephony_providers (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, queue_id) REFERENCES telephony_queues (tenant_id, id) ON DELETE SET NULL (queue_id)
);

CREATE TABLE agent_extensions (
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  provider_id uuid NOT NULL,
  extension   text NOT NULL CHECK (extension ~ '^[0-9A-Za-z*#_.-]{1,40}$'),
  user_id     uuid NOT NULL,
  PRIMARY KEY (tenant_id, provider_id, extension),
  UNIQUE (tenant_id, provider_id, user_id),
  FOREIGN KEY (tenant_id, provider_id) REFERENCES telephony_providers (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id) ON DELETE CASCADE
);

CREATE TABLE calls (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id        uuid NOT NULL REFERENCES tenants (id),
  provider_id      uuid NOT NULL,
  provider_call_id text NOT NULL CHECK (length(provider_call_id) BETWEEN 1 AND 200),
  direction        text NOT NULL CHECK (direction IN ('in', 'out')),
  from_e164        text NOT NULL CHECK (from_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  to_e164          text NOT NULL CHECK (to_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  status           text NOT NULL CHECK (status IN ('ringing', 'answered', 'held', 'ended')),
  cause            text CHECK (cause IN ('completed', 'busy', 'no_answer', 'failed', 'canceled')),
  ringing_at       timestamptz,
  answered_at      timestamptz,
  ended_at         timestamptz,
  held_sec         integer NOT NULL DEFAULT 0 CHECK (held_sec >= 0),
  duration_sec     integer CHECK (duration_sec >= 0),
  talk_sec         integer CHECK (talk_sec >= 0),
  clock_skew_sec   integer NOT NULL DEFAULT 0,
  agent_extension  text,
  agent_user_id    uuid,
  queue_id         uuid,
  -- The customer record the call is about (matched by number, or chosen on the screen pop).
  related_type     text CHECK (related_type IN ('contact', 'account', 'lead')),
  related_id       uuid,
  customer_segment segment,
  source           text NOT NULL CHECK (source IN ('webhook', 'click_to_call')),
  logged_at        timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, provider_id, provider_call_id),
  CHECK ((related_type IS NULL) = (related_id IS NULL)),
  FOREIGN KEY (tenant_id, provider_id) REFERENCES telephony_providers (tenant_id, id),
  FOREIGN KEY (tenant_id, agent_user_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, queue_id) REFERENCES telephony_queues (tenant_id, id) ON DELETE SET NULL (queue_id),
  FOREIGN KEY (tenant_id, related_type, related_id) REFERENCES record_registry (tenant_id, record_type, record_id) ON DELETE SET NULL (related_type, related_id)
);
CREATE INDEX calls_list ON calls (tenant_id, id DESC);
CREATE INDEX calls_agent ON calls (tenant_id, agent_user_id, id DESC);
CREATE INDEX calls_related ON calls (tenant_id, related_type, related_id) WHERE related_id IS NOT NULL;
CREATE TRIGGER calls_touch BEFORE UPDATE ON calls FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- Every normalized event as received; a resend (same provider event id) is one row.
CREATE TABLE call_events (
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id         uuid NOT NULL REFERENCES tenants (id),
  provider_id       uuid NOT NULL,
  provider_event_id text NOT NULL CHECK (length(provider_event_id) BETWEEN 1 AND 200),
  provider_call_id  text NOT NULL,
  call_id           uuid,
  type              text NOT NULL,
  occurred_at       timestamptz NOT NULL,
  received_at       timestamptz NOT NULL DEFAULT now(),
  event             jsonb NOT NULL,
  processed_at      timestamptz,
  error             text CHECK (length(error) <= 1000),
  attempts          integer NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, provider_id, provider_event_id),
  FOREIGN KEY (tenant_id, provider_id) REFERENCES telephony_providers (tenant_id, id),
  FOREIGN KEY (tenant_id, call_id) REFERENCES calls (tenant_id, id)
);
CREATE INDEX call_events_call ON call_events (tenant_id, provider_id, provider_call_id);
CREATE INDEX call_events_unprocessed ON call_events (received_at) WHERE processed_at IS NULL;

-- Events no tenant could be found for (unknown DID, a DID of another tenant, an unknown provider): never processed,
-- kept for the platform operator. No tenant: a global table (packages/db/src/schema.ts GLOBAL_TABLES).
CREATE TABLE telephony_unrouted_events (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  provider_id uuid,
  reason      text NOT NULL CHECK (reason IN ('unknown_provider', 'unknown_did', 'did_of_other_tenant', 'provider_disabled')),
  to_e164     text,
  payload     jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX telephony_unrouted_events_at ON telephony_unrouted_events (received_at DESC);

CREATE TABLE dnc_numbers (
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  e164       text NOT NULL CHECK (e164 ~ '^\+[1-9][0-9]{6,14}$'),
  reason     text NOT NULL DEFAULT '' CHECK (length(reason) <= 300),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, e164)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['telephony_providers', 'telephony_queues', 'telephony_numbers', 'agent_extensions', 'calls', 'call_events', 'dnc_numbers'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I AS RESTRICTIVE USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id())', t);
    EXECUTE format('CREATE POLICY tenant_access ON %I USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;
-- No segment rule on calls: the agent who took a call sees it whoever the caller is; the customer record behind it is
-- shown only to whoever may read that record (CC-05). `customer_segment` (the linked record's) is kept for reports and
-- is not a visibility column, hence its name (the ADR-0010 schema guard binds a `segment` column to a segment policy).
-- Unrouted events: anyone may file one, only the platform operator reads them.
ALTER TABLE telephony_unrouted_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE telephony_unrouted_events FORCE ROW LEVEL SECURITY;
CREATE POLICY unrouted_file ON telephony_unrouted_events FOR INSERT WITH CHECK (true);
CREATE POLICY unrouted_operator_read ON telephony_unrouted_events FOR SELECT USING (app.is_operator());
GRANT SELECT, INSERT, UPDATE, DELETE ON telephony_providers, telephony_queues, telephony_numbers, agent_extensions, dnc_numbers TO flexa_app;
GRANT SELECT, INSERT, UPDATE ON calls, call_events TO flexa_app;
GRANT INSERT ON telephony_unrouted_events TO flexa_app;

-- Before a tenant is known: the provider's tenant (webhook URL) and the DID's tenant. Nothing else leaves.
CREATE FUNCTION app.telephony_route(p_provider uuid, p_did text) RETURNS TABLE (provider_tenant uuid, provider_status text, did_tenant uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT (SELECT p.tenant_id FROM telephony_providers p WHERE p.id = p_provider),
         (SELECT p.status FROM telephony_providers p WHERE p.id = p_provider),
         (SELECT n.tenant_id FROM telephony_numbers n WHERE n.e164 = p_did)
$$;
REVOKE ALL ON FUNCTION app.telephony_route(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.telephony_route(uuid, text) TO flexa_app;
-- A DID is free when no tenant holds it (asked when one is added; it answers nothing about the holder).
CREATE FUNCTION app.telephony_number_taken(p_did text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (SELECT 1 FROM telephony_numbers WHERE e164 = p_did)
$$;
REVOKE ALL ON FUNCTION app.telephony_number_taken(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.telephony_number_taken(text) TO flexa_app;
-- Events still waiting (a failed processing is tried again by the hourly job).
CREATE FUNCTION app.unprocessed_call_events(p_limit integer) RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT e.tenant_id, e.id FROM call_events e WHERE e.processed_at IS NULL AND e.received_at < now() - interval '1 minute' AND e.attempts < 10
  ORDER BY e.received_at LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION app.unprocessed_call_events(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.unprocessed_call_events(integer) TO flexa_app;
-- Calls ended a while ago that never reached the timeline (an event did not come).
CREATE FUNCTION app.unlogged_calls(p_limit integer) RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT c.tenant_id, c.id FROM calls c WHERE c.status = 'ended' AND c.logged_at IS NULL AND c.ended_at < now() - interval '5 minutes' ORDER BY c.ended_at LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION app.unlogged_calls(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.unlogged_calls(integer) TO flexa_app;
