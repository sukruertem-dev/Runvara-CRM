-- no-transaction
-- P13c §18: webhook_deliveries grows with every event of every subscription; the index is built without blocking
-- deliveries (CONCURRENTLY, statement by statement). IF NOT EXISTS: a run after a failed build continues; an invalid
-- index left by one stops the migration until it is dropped (docs/ops/runbook.md).
CREATE INDEX CONCURRENTLY IF NOT EXISTS webhook_deliveries_failures ON webhook_deliveries (created_at) WHERE status IN ('failed', 'dead');
