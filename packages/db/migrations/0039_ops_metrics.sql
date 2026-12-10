-- P13c (docs/p13-plan.md §21): platform totals for GET /metrics. Counts only, over all tenants: no tenant id, name or
-- content leaves. Each count reads a partial index (0040 adds the one for failed webhook deliveries).
CREATE FUNCTION app.ops_metrics() RETURNS TABLE (name text, value double precision)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT 'outbox_backlog', count(*)::float8 FROM outbox_events WHERE published_at IS NULL
  UNION ALL
  SELECT 'outbox_oldest_seconds', COALESCE(extract(epoch FROM now() - min(occurred_at)), 0)::float8 FROM outbox_events WHERE published_at IS NULL
  UNION ALL
  SELECT 'dead_letters_open', count(*)::float8 FROM dead_letters WHERE replayed_at IS NULL
  UNION ALL
  SELECT 'webhook_deliveries_dead_24h', count(*)::float8 FROM webhook_deliveries WHERE status = 'dead' AND created_at > now() - interval '24 hours'
  UNION ALL
  SELECT 'webhook_deliveries_failing_24h', count(*)::float8 FROM webhook_deliveries WHERE status = 'failed' AND created_at > now() - interval '24 hours'
  UNION ALL
  SELECT 'call_events_unprocessed', count(*)::float8 FROM call_events WHERE processed_at IS NULL AND received_at < now() - interval '1 minute'
  UNION ALL
  SELECT 'telephony_unrouted_1h', count(*)::float8 FROM telephony_unrouted_events WHERE received_at > now() - interval '1 hour'
$$;
REVOKE ALL ON FUNCTION app.ops_metrics() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ops_metrics() TO flexa_app;
