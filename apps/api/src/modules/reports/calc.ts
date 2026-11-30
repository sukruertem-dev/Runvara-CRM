import type { Db } from '@flexa/db';
import { activityRules } from '../quotes/forecast.service';
import { settingValue } from '../telephony/settings';
import type { Calc } from './datasets';

/** The tenant's call thresholds (call_center.service_level, B146): wallboard and reports read the same values. */
export async function callThresholds(tx: Db): Promise<Pick<Calc, 'serviceLevelSec' | 'fcrHours' | 'attributionDays'>> {
  const v = await settingValue(tx, 'call_center.service_level');
  return { serviceLevelSec: Number(v.thresholdSeconds), fcrHours: Number(v.fcrHours), attributionDays: Number(v.attributionDays) };
}

/** The calculation settings of a tenant (inside its transaction): currency, time zone, the B2B activity rule and
 *  the call thresholds. Settings of a module that is off keep their defaults (nothing reads them). */
export async function loadCalc(tx: Db, tenantId: string, base: Pick<Calc, 'currency' | 'tz'>, modules: ReadonlySet<string>): Promise<Calc> {
  const rules = modules.has('sales_b2b') ? await activityRules(tx, tenantId) : { staleDays: 14 };
  return { ...base, staleDays: rules.staleDays, ...(await callThresholds(tx)) };
}
