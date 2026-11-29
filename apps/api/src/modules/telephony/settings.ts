import { configKey, mergeLayer, type JsonObject } from '@flexa/config';
import { sql, type Db } from '@flexa/db';

/** A tenant setting's effective value (tenant layer over the registered default). */
export async function settingValue(tx: Db, key: string): Promise<JsonObject> {
  const r = await tx.execute<{ value: JsonObject }>(sql`
    SELECT v.value FROM tenant_settings_head h JOIN tenant_settings v USING (tenant_id, scope_type, scope_id, key, version)
    WHERE h.scope_type = 'tenant' AND h.key = ${key}`);
  const def = configKey(key);
  if (!def) throw new Error(`setting ${key} is not registered`);
  return mergeLayer(def.default, r.rows[0]?.value ?? {});
}
