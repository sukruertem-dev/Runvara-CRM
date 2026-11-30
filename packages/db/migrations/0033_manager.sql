-- P11c (docs/p11-plan.md §15–21): the manager's board, reassignment and hand-over, team activity, wallboard queues.

-- Team activity (MGR-08): the timeline events a person caused, by period.
CREATE INDEX activity_events_actor ON activity_events (tenant_id, actor_id, occurred_at DESC) WHERE actor_id IS NOT NULL;

-- Wallboard queues (CC-14): today's calls of a queue, and the calls ringing in it now.
CREATE INDEX calls_queue ON calls (tenant_id, queue_id, created_at DESC) WHERE queue_id IS NOT NULL;
CREATE INDEX calls_live ON calls (tenant_id, queue_id) WHERE status <> 'ended';

-- A leaving member's hand-over (MGR-03): what moved to whom, and what else was done.
CREATE TABLE user_handovers (
  id                  uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id           uuid NOT NULL REFERENCES tenants (id),
  user_id             uuid NOT NULL,
  by_user_id          uuid NOT NULL,
  -- {default: uuid, <type>: uuid}: who received each record type.
  plan                jsonb NOT NULL CHECK (jsonb_typeof(plan) = 'object'),
  -- {<type>: count}
  moved               jsonb NOT NULL CHECK (jsonb_typeof(moved) = 'object'),
  shared_views        integer NOT NULL DEFAULT 0 CHECK (shared_views >= 0),
  shared_reports      integer NOT NULL DEFAULT 0 CHECK (shared_reports >= 0),
  pending_requests    integer NOT NULL DEFAULT 0 CHECK (pending_requests >= 0),
  removed_memberships boolean NOT NULL DEFAULT false,
  suspended           boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, by_user_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX user_handovers_user ON user_handovers (tenant_id, user_id, created_at DESC);
CREATE TRIGGER user_handovers_immutable BEFORE UPDATE ON user_handovers FOR EACH STATEMENT EXECUTE FUNCTION app.forbid_mutation();

ALTER TABLE user_handovers ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_handovers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON user_handovers AS RESTRICTIVE USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
CREATE POLICY tenant_access ON user_handovers USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON user_handovers TO flexa_app;

-- Sign-ins of members of the current tenant (team activity, MGR-08). Sign-in events are readable by their own person
-- only (RLS); this returns counts and the last time only, for the people the caller names, in this tenant.
CREATE FUNCTION app.member_sign_ins(p_users uuid[], p_from timestamptz, p_until timestamptz)
RETURNS TABLE (user_id uuid, sign_ins integer, last_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT e.user_id, count(*)::int, max(e.at)
  FROM auth_events e
  WHERE app.tenant_id() IS NOT NULL AND e.tenant_id = app.tenant_id() AND e.user_id = ANY (p_users)
    AND e.kind = 'auth.login' AND e.at >= p_from AND e.at < p_until
  GROUP BY e.user_id
$$;
REVOKE ALL ON FUNCTION app.member_sign_ins(uuid[], timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.member_sign_ins(uuid[], timestamptz, timestamptz) TO flexa_app;

-- Suspends a member of the current tenant at the end of a hand-over (Admin, users.manage): the membership stays (the
-- records and history point to it), their rights version moves on and their sessions in this tenant end.
CREATE FUNCTION app.suspend_member(p_user uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  tid uuid := app.tenant_id();
BEGIN
  IF tid IS NULL THEN RAISE EXCEPTION 'no tenant context' USING ERRCODE = 'insufficient_privilege'; END IF;
  UPDATE memberships SET status = 'suspended', authz_version = authz_version + 1 WHERE tenant_id = tid AND user_id = p_user AND status = 'active';
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE auth_sessions SET revoked_at = now(), revoke_reason = 'member_suspended' WHERE user_id = p_user AND tenant_id = tid AND revoked_at IS NULL;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION app.suspend_member(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.suspend_member(uuid) TO flexa_app;

-- Hand-over of a member's workspace views (MGR-03): views are writable by their owner only (RLS), so the hand-over,
-- authorized by the API, gives the shared ones to the receiver here. Personal views stay with their owner.
CREATE FUNCTION app.handover_views(p_from uuid, p_to uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  tid uuid := app.tenant_id();
  n integer;
BEGIN
  IF tid IS NULL THEN RAISE EXCEPTION 'no tenant context' USING ERRCODE = 'insufficient_privilege'; END IF;
  PERFORM 1 FROM memberships WHERE tenant_id = tid AND user_id = p_to AND status = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'the receiver is not an active member' USING ERRCODE = 'invalid_parameter_value'; END IF;
  -- A same-named view of the receiver keeps its name; the handed-over one is marked.
  UPDATE saved_views v SET owner_user_id = p_to, version = v.version + 1,
      name = CASE WHEN EXISTS (SELECT 1 FROM saved_views x WHERE x.tenant_id = tid AND x.owner_user_id = p_to AND x.resource_type = v.resource_type AND lower(x.name) = lower(v.name))
        THEN left(v.name, 100) || ' (' || left(v.id::text, 8) || ')' ELSE v.name END
    WHERE v.tenant_id = tid AND v.owner_user_id = p_from AND v.visibility = 'workspace';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION app.handover_views(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.handover_views(uuid, uuid) TO flexa_app;
