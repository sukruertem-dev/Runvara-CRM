import { defaultEnabledPolicies } from '@flexa/authz';
import { configKey, mergeLayer, type JsonObject } from '@flexa/config';
import { sql, type Db } from '@flexa/db';

// Tenant policies of the matrix (§10.2.4, `policy:` on a grant) that the Admin turns on in settings. A grant bound to
// a policy that is off is denied by `can()` (`policy_disabled`). Policies without a setting keep their matrix default.

type Json = JsonObject;
/** Setting key → the policies it decides, each read from one boolean field of the effective value. */
const FROM_SETTINGS: Record<string, Record<string, string>> = {
  'call_center.recording_policy': { recording_listen_enabled: 'listenTeam', recording_listen_own_enabled: 'listenOwn' },
  'call_center.monitoring_policy': { live_monitoring_enabled: 'enabled' },
  'reporting.export_policy': { report_export_enabled: 'enabled' },
  'ai_assistant.settings': { ai_user_reports_enabled: 'personReportsEnabled' },
};

export async function loadEnabledPolicies(tx: Db): Promise<Set<string>> {
  const enabled = defaultEnabledPolicies();
  const keys = Object.keys(FROM_SETTINGS);
  const rows = (await tx.execute<{ key: string; value: Json }>(sql`
    SELECT h.key, v.value FROM tenant_settings_head h JOIN tenant_settings v USING (tenant_id, scope_type, scope_id, key, version)
    WHERE h.scope_type = 'tenant' AND h.key = ANY(${`{${keys.join(',')}}`}::text[])`)).rows;
  const stored = new Map(rows.map((r) => [r.key, r.value]));
  for (const [key, policies] of Object.entries(FROM_SETTINGS)) {
    const def = configKey(key);
    if (!def) throw new Error(`setting ${key} is not registered`);
    const value = mergeLayer(def.default, stored.get(key) ?? {});
    for (const [policy, field] of Object.entries(policies)) {
      if (value[field] === true) enabled.add(policy);
      else enabled.delete(policy);
    }
  }
  return enabled;
}
