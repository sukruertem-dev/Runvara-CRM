-- P11a (docs/p11-plan.md §5, AC-F7-5): erasing a member. The membership cannot be deleted (records keep their
-- creator and history), so it is suspended; what the person owns goes to another member; their personal links in
-- the workspace go; and when they belong to no other workspace, their personal data is anonymized. Runs as the
-- definer because `users` rows are writable only by their owner (RLS) and sessions/credentials are global.

CREATE FUNCTION app.erase_member(p_user uuid, p_transfer uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  tid uuid := app.tenant_id();
  counts jsonb := '{}';
  n bigint;
  t text;
  anonymized boolean := false;
BEGIN
  IF tid IS NULL THEN RAISE EXCEPTION 'no tenant context' USING ERRCODE = 'insufficient_privilege'; END IF;
  PERFORM 1 FROM memberships WHERE tenant_id = tid AND user_id = p_user FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not a member' USING ERRCODE = 'no_data_found'; END IF;
  IF p_transfer = p_user THEN RAISE EXCEPTION 'cannot transfer to the same person' USING ERRCODE = 'invalid_parameter_value'; END IF;
  PERFORM 1 FROM memberships WHERE tenant_id = tid AND user_id = p_transfer AND status = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'the new owner is not an active member' USING ERRCODE = 'invalid_parameter_value'; END IF;

  -- What they own goes to the new owner.
  FOREACH t IN ARRAY ARRAY['accounts', 'contacts', 'leads', 'opportunities', 'cases'] LOOP
    EXECUTE format('UPDATE %I SET owner_user_id = $1 WHERE tenant_id = $2 AND owner_user_id = $3', t) USING p_transfer, tid, p_user;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n > 0 THEN counts := jsonb_set(counts, ARRAY[t], to_jsonb(n)); END IF;
  END LOOP;
  UPDATE tasks SET owner_id = p_transfer, owner_user_id = p_transfer WHERE tenant_id = tid AND owner_type = 'user' AND owner_user_id = p_user;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN counts := jsonb_set(counts, '{tasks}', to_jsonb(n)); END IF;
  UPDATE tasks SET assignee_user_id = p_transfer WHERE tenant_id = tid AND assignee_user_id = p_user;
  UPDATE callbacks SET owner_user_id = p_transfer WHERE tenant_id = tid AND owner_user_id = p_user AND status = 'pending';
  UPDATE saved_views SET owner_user_id = p_transfer WHERE tenant_id = tid AND owner_user_id = p_user AND visibility = 'workspace';
  DELETE FROM saved_views WHERE tenant_id = tid AND owner_user_id = p_user;

  -- Their personal links in the workspace.
  DELETE FROM user_roles WHERE tenant_id = tid AND user_id = p_user;
  DELETE FROM user_segment_grants WHERE tenant_id = tid AND user_id = p_user;
  DELETE FROM team_members WHERE tenant_id = tid AND user_id = p_user;
  DELETE FROM queue_members WHERE tenant_id = tid AND user_id = p_user;
  DELETE FROM approval_limits WHERE tenant_id = tid AND user_id = p_user;
  DELETE FROM agent_extensions WHERE tenant_id = tid AND user_id = p_user;
  DELETE FROM agent_states WHERE tenant_id = tid AND user_id = p_user;
  DELETE FROM notification_deliveries WHERE tenant_id = tid AND user_id = p_user;
  DELETE FROM notifications WHERE tenant_id = tid AND user_id = p_user;
  DELETE FROM notification_preferences WHERE tenant_id = tid AND user_id = p_user;
  DELETE FROM push_subscriptions WHERE tenant_id = tid AND user_id = p_user;
  DELETE FROM user_dashboards WHERE tenant_id = tid AND user_id = p_user;
  UPDATE memberships SET status = 'suspended' WHERE tenant_id = tid AND user_id = p_user;
  UPDATE auth_sessions SET revoked_at = now(), revoke_reason = 'member_erased' WHERE user_id = p_user AND tenant_id = tid AND revoked_at IS NULL;

  -- Nowhere else: the person's data itself (the row stays for the history that points to it).
  IF NOT EXISTS (SELECT 1 FROM memberships WHERE user_id = p_user AND status = 'active')
     AND NOT EXISTS (SELECT 1 FROM platform_operators WHERE user_id = p_user) THEN
    UPDATE users SET email = 'deleted+' || id::text || '@invalid', display_name = 'Silinmiş kullanıcı', status = 'disabled', anonymized_at = now()
    WHERE id = p_user;
    DELETE FROM user_credentials WHERE user_id = p_user;
    DELETE FROM user_mfa WHERE user_id = p_user;
    DELETE FROM refresh_tokens WHERE user_id = p_user;
    DELETE FROM email_tokens WHERE user_id = p_user;
    UPDATE auth_sessions SET revoked_at = now(), revoke_reason = 'member_erased' WHERE user_id = p_user AND revoked_at IS NULL;
    anonymized := true;
  END IF;
  RETURN jsonb_build_object('transferred', counts, 'anonymized', anonymized);
END $$;
REVOKE ALL ON FUNCTION app.erase_member(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.erase_member(uuid, uuid) TO flexa_app;

-- Retention (privacy.retention): read notifications of the current tenant past the period. Notifications are readable
-- by their recipient only (RLS), so the system job deletes them here.
CREATE FUNCTION app.purge_read_notifications(p_days integer) RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  WITH d AS (DELETE FROM notifications WHERE tenant_id = app.tenant_id() AND read_at IS NOT NULL AND read_at < now() - make_interval(days => p_days) RETURNING 1)
  SELECT count(*)::int FROM d
$$;
REVOKE ALL ON FUNCTION app.purge_read_notifications(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.purge_read_notifications(integer) TO flexa_app;
