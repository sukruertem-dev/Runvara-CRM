import { Inject, Injectable } from '@nestjs/common';
import { can, permissionScope, recordScope } from '@flexa/authz';
import { ReportQuery, type ReportCatalog, type ReportPeriod, type ReportResult, type ReportSection, type SavedReportDefinition, type z } from '@flexa/contracts';
import { sql, type Db, type DbHandle } from '@flexa/db';
import { authorize } from '../../common/authorize';
import { ProblemError } from '../../common/problem';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';
import { loadCalc } from './calc';
import { DATASETS, datasetAvailable, visibleParts, type Calc, type Cx, type Dataset } from './datasets';
import { plan, resolvePeriod, runLive, runSummary, summaryDefinition, summaryEligible, type Range, type Scope } from './engine';
import { READY, readyByKey, runSpecial, SPECIAL_DATASET, type QuerySection, type ReadyReport, type SpecialSection } from './ready';
import { ReportReadModel } from './read-model';

// The report service (docs/p11-plan.md §8–9): catalogue, builder queries and ready reports, always as the caller —
// their record predicate and their reports.view scope (own, team, all), on the report pool (ADR-0028).

type Query = z.output<typeof ReportQuery>;
type Period = z.output<typeof ReportPeriod>;
type Result = z.output<typeof ReportResult>;
type Section = z.output<typeof ReportSection>;
type Definition = z.output<typeof SavedReportDefinition>;

interface Wanted {
  titleKey: string | null;
  sections: readonly (({ key: string; chart: Section['chart']; query: Query; current: boolean }) | SpecialSection)[];
}

/** Whose rows the caller's reports cover (reports.view): everyone, their teams' members, or themselves. */
export function reportScope(t: TenantRequestContext): Scope {
  authorize(t, 'reports.view', 'read');
  const s = permissionScope(t.authz, 'reports.view', 'read');
  if (s.kind === 'all') return { kind: 'all', owners: null };
  const ids = new Set([t.principal.userId]);
  if (s.kind === 'scoped' && s.team) for (const u of [...t.access.teamMemberIds, ...t.access.managedMemberIds]) ids.add(u);
  return { kind: s.kind === 'scoped' && s.team ? 'team' : 'own', owners: [...ids].sort() };
}

const isSpecial = (s: QuerySection | SpecialSection): s is SpecialSection => 'special' in s;

@Injectable()
export class ReportsService {
  constructor(@Inject(DB) private readonly db: DbHandle, private readonly rm: ReportReadModel) {}

  private calc(tx: Db, t: TenantRequestContext): Promise<Calc> {
    return loadCalc(tx, t.tenant.id, { currency: t.tenant.currency, tz: t.tenant.timezone }, t.authz.enabledModules);
  }

  // ------------------------------------------------------------------ catalogue
  /** Can the caller run this section (data set there, every measure and grouping visible)? */
  private sectionAvailable(t: TenantRequestContext, s: QuerySection | SpecialSection): boolean {
    if (isSpecial(s)) return datasetAvailable(t, DATASETS[SPECIAL_DATASET[s.special]]);
    const d = DATASETS[s.query.dataset];
    if (!datasetAvailable(t, d)) return false;
    const v = visibleParts(t, d);
    return s.query.measures.every((m) => v.measures.some((x) => x.key === m))
      && (s.query.dateField === undefined || v.dates.includes(s.query.dateField))
      && (s.query.groupBy ?? []).every((g) => v.dates.includes(g.field) || v.dimensions.some((x) => x.key === g.field));
  }

  private readyFor(t: TenantRequestContext, r: ReadyReport): ReadyReport | null {
    if (r.when && !r.when(t)) return null;
    const sections = r.sections.filter((s) => this.sectionAvailable(t, s));
    return sections.length ? { ...r, sections } : null;
  }

  async catalog(t: TenantRequestContext): Promise<z.output<typeof ReportCatalog>> {
    const scope = reportScope(t);
    const datasets = Object.values(DATASETS).filter((d) => datasetAvailable(t, d));
    const filterFields = await this.db.withTenant(dbCtx(t), async (tx) => Promise.all(datasets.map((d) => d.registry(tx, t))));
    return {
      datasets: datasets.map((d, i) => {
        const v = visibleParts(t, d);
        return {
          key: d.key,
          labelKey: `report.dataset.${d.key}`,
          defaultDateField: d.defaultDate,
          dateFields: v.dates,
          dimensions: [
            ...v.dates.map((k) => ({ key: k, type: 'date', labelKey: `report.dim.${k}` })),
            ...v.dimensions.map((x) => ({ key: x.key, type: x.type, labelKey: `report.dim.${x.key}`, ...(x.enumValues ? { enumValues: [...x.enumValues] } : {}) })),
          ],
          measures: v.measures.map((m) => ({ key: m.key, type: m.type, labelKey: `report.measure.${m.key}`, summary: m.summary })),
          filterFields: Object.entries(filterFields[i] ?? {}).map(([key, f]) => ({ key, type: f.type, ...(f.enumValues ? { enumValues: [...f.enumValues] } : {}) })),
        };
      }),
      ready: READY.flatMap((r) => (this.readyFor(t, r) ? [{ key: r.key, group: r.group, titleKey: `report.ready.${r.key}.title`, descriptionKey: `report.ready.${r.key}.description` }] : [])),
      canBuild: can(t.authz, 'reports.builder.use', 'read').allow,
      canSchedule: can(t.authz, 'reports.schedule.manage').allow,
      canExport: can(t.authz, 'reports.export').allow,
      scope: scope.kind,
    };
  }

  // ------------------------------------------------------------------ running
  /** A builder query (needs the builder permission). */
  run(t: TenantRequestContext, query: Query): Promise<Result> {
    authorize(t, 'reports.builder.use', 'read');
    return this.runQuery(t, query);
  }

  /** A query run by whoever may see reports (a saved report, a schedule, an export of either). */
  runQuery(t: TenantRequestContext, query: Query): Promise<Result> {
    if (!datasetAvailable(t, DATASETS[query.dataset])) throw new ProblemError('NOT_FOUND');
    return this.compute(t, { titleKey: null, sections: [{ key: query.dataset, chart: query.groupBy[0] && query.groupBy[0].field in DATASETS[query.dataset].dates ? 'trend' : query.groupBy.length ? 'bar' : 'table', query, current: false }] }, query.period);
  }

  runReady(t: TenantRequestContext, key: string, period: Period): Promise<Result> {
    reportScope(t);
    const base = readyByKey(key);
    const r = base ? this.readyFor(t, base) : null;
    if (!r) throw new ProblemError('NOT_FOUND');
    return this.compute(t, {
      titleKey: `report.ready.${r.key}.title`,
      sections: r.sections.map((s) => (isSpecial(s) ? s : { key: s.key, chart: s.chart, current: s.current ?? false, query: ReportQuery.parse({ ...s.query, period }) })),
    }, period);
  }

  /** Several queries computed together as the caller (the manager's board, the AI collector): the same scope and pool
   *  as any report. Each section keeps its key; the caller leaves out data sets that are not there for them. `live`
   *  skips the result cache and the daily summary, for figures that must agree with records read at the same moment
   *  (the AI packet lists records next to its numbers). */
  runSections(t: TenantRequestContext, sections: readonly { key: string; query: Query; current: boolean }[], period: Period, opts: { live?: boolean; only?: string } = {}): Promise<Result> {
    // `only`: one person's records, narrowed before grouping and limiting, so their row is never cut off by the row limit.
    return this.compute(t, { titleKey: 'manager.board', sections: sections.map((s) => ({ ...s, chart: 'table' as const })) }, period, opts.live === true, opts.only);
  }

  runDefinition(t: TenantRequestContext, def: Definition): Promise<Result> {
    return def.kind === 'query' ? this.runQuery(t, def.query) : this.runReady(t, def.key, def.period);
  }

  /** Checks a definition before it is saved: the data set, measures and filter must be the caller's. */
  async validate(t: TenantRequestContext, def: Definition): Promise<void> {
    if (def.kind === 'ready') {
      const base = readyByKey(def.key);
      if (!base || !this.readyFor(t, base)) throw new ProblemError('NOT_FOUND');
      return;
    }
    authorize(t, 'reports.builder.use', 'read');
    const d = DATASETS[def.query.dataset];
    if (!datasetAvailable(t, d)) throw new ProblemError('NOT_FOUND');
    await this.db.withTenant(dbCtx(t), async (tx) => { await plan(tx, { ...(await this.calc(tx, t)), t }, def.query, null); });
  }

  private async compute(t: TenantRequestContext, wanted: Wanted, period: Period, live = false, only?: string): Promise<Result> {
    const base = reportScope(t);
    const scope: Scope = only === undefined ? base : { kind: base.kind, owners: base.owners === null || base.owners.includes(only) ? [only] : [] };
    const range = resolvePeriod(period, t.tenant.timezone);
    // The settings the SQL depends on (stale days, call thresholds) are part of the key: a change shows at once.
    const calc = await this.db.withTenant(dbCtx(t), (tx) => this.calc(tx, t));
    const key = this.rm.key(t, { wanted, range, scope, calc });
    const run = () => this.rm.read(t, async (tx) => {
      const cx: Cx = { ...calc, t };
      const sections: Section[] = [];
      for (const s of wanted.sections) {
        if (isSpecial(s)) { sections.push(await runSpecial(tx, cx, s, range, scope)); continue; }
        const p = await plan(tx, cx, s.query, s.current ? null : range);
        const fresh = !live && summaryEligible(p, scope, this.fullRead(t, p.dataset)) ? await this.freshAt(tx, p.dataset, cx) : null;
        const out = fresh ? await runSummary(tx, cx, p, fresh) : await runLive(tx, cx, p, scope);
        sections.push(wanted.titleKey ? { ...out, key: s.key, titleKey: `report.section.${s.key}`, chart: s.chart } : out);
      }
      return { titleKey: wanted.titleKey, period: range, scope: scope.kind, currency: t.tenant.currency, generatedAt: new Date().toISOString(), cached: false, sections } satisfies Result;
    });
    if (live) return run();
    const { value, cached } = await this.rm.cached(key, run);
    return { ...value, cached };
  }

  /** The caller reads every row of the data set (no record predicate narrows it). */
  private fullRead(t: TenantRequestContext, d: Dataset): boolean {
    return recordScope(t.authz, 'read', d.resource).kind === 'all';
  }

  /** When the data set's summary was last refreshed with its current definition; null = not usable. */
  private async freshAt(tx: Db, d: Dataset, calc: Calc): Promise<string | null> {
    const r = await tx.execute<{ at: Date | string }>(sql`SELECT refreshed_at AS at FROM report_refresh_state WHERE dataset = ${d.key} AND definition = ${summaryDefinition(d, calc)}`);
    const at = r.rows[0]?.at;
    return at ? new Date(at).toISOString() : null;
  }
}

export type { Range };
