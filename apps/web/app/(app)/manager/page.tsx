'use client';

import { Alert, Badge, Button, Checkbox, Combobox, EmptyState, ErrorState, Field, SegmentedControl, Select, Skeleton, Tabs, TabsList, TabsTrigger, useToast } from '@flexa/ui';
import { Gauge, UserMinus, Users } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { useApp } from '../../../lib/app-context';
import { errorText } from '../../../lib/catalog';
import { dateTime, formatNumber } from '../../../lib/format';
import { t, tOptional } from '../../../lib/i18n';
import { PERIODS, useBoard, useReassign, useReassignPreview, useTeamActivity, type Board, type BoardPerson, type Period, type RecordKind } from '../../../lib/manager';
import { valueText } from '../../../lib/reports';
import { PageContainer } from '../../_components/app-shell';

// The manager's board (MGR-02, MGR-03, MGR-08; docs/p11-plan.md §16–19, §22): the team at a glance, what the team did,
// and moving a person's records. Each tab shows only with the right behind it; figures are the caller's scope.

type Tab = 'team' | 'activity' | 'reassign';
const STATE_TONE = { ready: 'success', on_call: 'warning', wrap_up: 'info', break: 'neutral', offline: 'neutral' } as const;

export default function ManagerPage() {
  const { can, nav } = useApp();
  const tabs: Tab[] = [
    ...(can('manager.cockpit.view') ? (['team'] as const) : []),
    ...(can('audit.read') ? (['activity'] as const) : []),
    ...(can('task.reassign') && can('manager.cockpit.view') ? (['reassign'] as const) : []),
  ];
  const [tab, setTab] = useState<Tab | null>(null);
  const [period, setPeriod] = useState<Period>('today');
  if (!nav) return null;
  const current = tab && tabs.includes(tab) ? tab : tabs[0];
  if (!current) return <PageContainer><h1 className="sr-only">{t('mgr.title')}</h1><EmptyState icon={Gauge} title={t('mgr.title')} description={t('mgr.forbidden')} /></PageContainer>;
  return (
    <PageContainer wide>
      <div className="mb-4 flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="m-0 font-display text-xl font-bold">{t('mgr.title')}</h1>
          <p className="m-0 mt-1 text-sm text-fg-muted">{t('mgr.lead')}</p>
        </div>
        {current !== 'reassign' ? (
          <SegmentedControl label={t('mgr.period')} value={period} onValueChange={setPeriod} options={PERIODS.map((p) => ({ value: p, label: t(`mgr.period.${p}`) }))} />
        ) : null}
      </div>
      {tabs.length > 1 ? (
        <Tabs value={current} onValueChange={(v) => { setTab(v as Tab); }}>
          <TabsList label={t('mgr.title')} className="mb-4 overflow-x-auto">
            {tabs.map((x) => <TabsTrigger key={x} value={x} aria-controls="manager-panel">{t(`mgr.tab.${x}`)}</TabsTrigger>)}
          </TabsList>
        </Tabs>
      ) : null}
      <div id="manager-panel" role="tabpanel" aria-label={t(`mgr.tab.${current}`)}>
        {current === 'team' ? <TeamTab period={period} /> : current === 'activity' ? <ActivityTab period={period} /> : <ReassignTab />}
      </div>
    </PageContainer>
  );
}

// ------------------------------------------------------------------ team
function TeamTab({ period }: { period: Period }) {
  const board = useBoard(period);
  if (board.isError) return <ErrorState title={errorText(board.error)} retryLabel={t('common.retry')} onRetry={() => { void board.refetch(); }} />;
  if (!board.data) return <Skeleton className="h-64 w-full" />;
  const b = board.data;
  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 text-xs text-fg-muted">{t('mgr.updated', { scope: t(`mgr.scope.${b.scope}`), when: dateTime(b.generatedAt) })}</p>
      {b.pendingApprovals ? (
        <Alert kind="info"><span className="mr-2">{t('mgr.pending', { n: b.pendingApprovals })}</span><Link href="/approvals" className="font-medium">{t('mgr.openApprovals')}</Link></Alert>
      ) : null}
      <Kpis b={b} />
      {b.people.length === 0 ? <EmptyState icon={Users} title={t('mgr.empty')} description={t('mgr.emptyBody')} /> : <People b={b} />}
    </div>
  );
}

function Kpis({ b }: { b: Board }) {
  const tiles: { key: string; label: string; value: string; tone?: 'danger' }[] = [];
  if (b.totals.tasks) {
    tiles.push({ key: 'open', label: t('mgr.kpi.open'), value: formatNumber(b.totals.tasks.open) });
    tiles.push({ key: 'overdue', label: t('mgr.kpi.overdue'), value: formatNumber(b.totals.tasks.overdue), ...(b.totals.tasks.overdue > 0 ? { tone: 'danger' as const } : {}) });
  }
  if (b.totals.b2b) {
    tiles.push({ key: 'pipeline', label: t('mgr.kpi.pipeline'), value: b.totals.b2b.pipelineValue === null ? t('mgr.hidden') : valueText(b.totals.b2b.pipelineValue, 'money', b.currency) });
    tiles.push({ key: 'won', label: t('mgr.kpi.won'), value: b.totals.b2b.wonAmount === null ? formatNumber(b.totals.b2b.wonCount) : valueText(b.totals.b2b.wonAmount, 'money', b.currency) });
  }
  if (b.totals.b2c) tiles.push({ key: 'revenue', label: t('mgr.kpi.revenue'), value: valueText(b.totals.b2c.revenue, 'money', b.currency) });
  if (b.totals.calls) tiles.push({ key: 'calls', label: t('mgr.kpi.calls'), value: formatNumber(b.totals.calls.answered) });
  return (
    <ul className="m-0 grid list-none grid-cols-2 gap-2 p-0 md:grid-cols-3 xl:grid-cols-6" data-testid="manager-kpis">
      {tiles.map((x) => (
        <li key={x.key} className="rounded-card border border-line bg-surface p-3">
          <p className="m-0 text-xs text-fg-muted">{x.label}</p>
          <p className={x.tone === 'danger' ? 'm-0 text-lg font-semibold tabular-nums text-danger' : 'm-0 text-lg font-semibold tabular-nums'}>{x.value}</p>
        </li>
      ))}
    </ul>
  );
}

function People({ b }: { b: Board }) {
  const money = (v: string | null) => (v === null ? t('mgr.hidden') : valueText(v, 'money', b.currency));
  const cell = 'py-2 pr-3 align-top';
  return (
    <div className="overflow-x-auto rounded-card border border-line bg-surface">
      <table className="w-full min-w-[720px] text-left text-sm" data-testid="manager-people">
        <caption className="sr-only">{t('mgr.tab.team')}</caption>
        <thead className="text-xs text-fg-muted">
          <tr className="border-b border-line">
            <th scope="col" className="px-3 py-2 font-medium">{t('mgr.col.person')}</th>
            {b.sections.tasks ? <th scope="col" className="py-2 pr-3 font-medium">{t('mgr.col.tasks')}</th> : null}
            {b.sections.b2b ? <th scope="col" className="py-2 pr-3 font-medium">{t('mgr.col.pipeline')}</th> : null}
            {b.sections.b2b ? <th scope="col" className="py-2 pr-3 font-medium">{t('mgr.col.won')}</th> : null}
            {b.sections.b2c ? <th scope="col" className="py-2 pr-3 font-medium">{t('mgr.col.orders')}</th> : null}
            {b.sections.calls ? <th scope="col" className="py-2 pr-3 font-medium">{t('mgr.col.calls')}</th> : null}
            {b.sections.targets ? <th scope="col" className="py-2 pr-3 font-medium">{t('mgr.col.target')}</th> : null}
            <th scope="col" className="py-2 pr-3 font-medium">{t('mgr.col.alerts')}</th>
          </tr>
        </thead>
        <tbody>
          {b.people.map((p) => <PersonRow key={p.user.id} p={p} b={b} money={money} cell={cell} />)}
        </tbody>
      </table>
    </div>
  );
}

function PersonRow({ p, b, money, cell }: { p: BoardPerson; b: Board; money: (v: string | null) => string; cell: string }) {
  return (
    <tr className="border-b border-line last:border-0" data-testid="manager-person">
      <th scope="row" className="px-3 py-2 text-left align-top font-semibold">{p.user.displayName}</th>
      {b.sections.tasks ? <td className={cell}>{p.tasks ? t('mgr.tasks', { open: String(p.tasks.open), overdue: String(p.tasks.overdue), closed: String(p.tasks.closed) }) : '–'}</td> : null}
      {b.sections.b2b ? (
        <td className={cell}>
          {p.b2b ? t('mgr.pipeline', { open: String(p.b2b.open), value: money(p.b2b.pipelineValue) }) : '–'}
          {p.b2b && p.b2b.stale > 0 ? <span className="block text-xs text-warning">{t('mgr.stale', { n: String(p.b2b.stale) })}</span> : null}
        </td>
      ) : null}
      {b.sections.b2b ? <td className={cell}>{p.b2b ? t('mgr.won', { count: String(p.b2b.wonCount), amount: money(p.b2b.wonAmount) }) : '–'}</td> : null}
      {b.sections.b2c ? <td className={cell}>{p.b2c ? t('mgr.orders', { count: String(p.b2c.orders), revenue: money(p.b2c.revenue) }) : '–'}</td> : null}
      {b.sections.calls ? (
        <td className={cell}>
          {p.calls ? (
            <>
              <Badge tone={STATE_TONE[p.calls.state]}>{t(`cc.state.${p.calls.state}`)}</Badge>
              <span className="block">{t('mgr.calls', { answered: String(p.calls.answered), count: String(p.calls.count) })}</span>
              {p.calls.ahtSec !== null ? <span className="block text-xs text-fg-muted">{t('mgr.aht', { aht: valueText(p.calls.ahtSec, 'seconds', b.currency) })}</span> : null}
            </>
          ) : '–'}
        </td>
      ) : null}
      {b.sections.targets ? (
        <td className={cell}>
          {p.targets.length === 0 ? <span className="text-fg-muted">{t('mgr.noTarget')}</span> : p.targets.map((g) => (
            <span key={g.id} className={g.atRisk ? 'block text-danger' : 'block'}>{t('mgr.target', { progress: formatNumber(g.progress), elapsed: formatNumber(g.elapsed) })}</span>
          ))}
        </td>
      ) : null}
      <td className={cell}>
        <span className="flex flex-wrap gap-1">{p.alerts.map((a) => <Badge key={a} tone={a === 'overdue' ? 'danger' : 'warning'}>{t(`mgr.alert.${a}`)}</Badge>)}</span>
      </td>
    </tr>
  );
}

// ------------------------------------------------------------------ activity
function ActivityTab({ period }: { period: Period }) {
  const [person, setPerson] = useState<{ id: string; name: string } | null>(null);
  const list = useTeamActivity(period, person?.id ?? null);
  if (list.isError) return <ErrorState title={errorText(list.error)} retryLabel={t('common.retry')} onRetry={() => { void list.refetch(); }} />;
  if (!list.data) return <Skeleton className="h-64 w-full" />;
  const a = list.data;
  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 text-sm text-fg-muted">{t('mgr.act.lead')}</p>
      <div className="overflow-x-auto rounded-card border border-line bg-surface">
        <table className="w-full min-w-[600px] text-left text-sm" data-testid="activity-people">
          <caption className="sr-only">{t('mgr.tab.activity')}</caption>
          <thead className="text-xs text-fg-muted">
            <tr className="border-b border-line">
              <th scope="col" className="px-3 py-2 font-medium">{t('mgr.col.person')}</th>
              <th scope="col" className="py-2 pr-3 font-medium">{t('mgr.act.events')}</th>
              <th scope="col" className="py-2 pr-3 font-medium">{t('mgr.act.tasksClosed')}</th>
              <th scope="col" className="py-2 pr-3 font-medium">{t('mgr.act.signIns')}</th>
              <th scope="col" className="py-2 pr-3 font-medium">{t('mgr.act.last')}</th>
              <th scope="col" className="py-2 pr-3"><span className="sr-only">{t('mgr.act.feed', { name: '' })}</span></th>
            </tr>
          </thead>
          <tbody>
            {a.people.map((p) => (
              <tr key={p.user.id} className="border-b border-line last:border-0">
                <th scope="row" className="px-3 py-2 text-left font-semibold">{p.user.displayName}</th>
                <td className="py-2 pr-3 tabular-nums">{formatNumber(Object.values(p.events).reduce((x, y) => x + y, 0))}</td>
                <td className="py-2 pr-3 tabular-nums">{formatNumber(p.tasksClosed)}</td>
                <td className="py-2 pr-3 tabular-nums">{formatNumber(p.signIns)}</td>
                <td className="py-2 pr-3">{p.lastActiveAt ? dateTime(p.lastActiveAt) : t('mgr.act.never')}</td>
                <td className="py-2 pr-3 text-right">
                  <Button size="sm" variant="secondary" onClick={() => { setPerson({ id: p.user.id, name: p.user.displayName }); }} data-testid="activity-show">
                    {t('mgr.act.show')}<span className="sr-only">: {p.user.displayName}</span>
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {person && a.feed ? (
        <section aria-labelledby="feed-title" className="rounded-card border border-line bg-surface p-4" data-testid="activity-feed">
          <div className="mb-2 flex items-center gap-2">
            <h2 id="feed-title" className="m-0 flex-1 text-base font-semibold">{t('mgr.act.feed', { name: person.name })}</h2>
            <Button size="sm" variant="ghost" onClick={() => { setPerson(null); }}>{t('mgr.act.close')}</Button>
          </div>
          {a.feed.length === 0 ? <p className="m-0 text-sm text-fg-muted">{t('mgr.act.none')}</p> : (
            <ol className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
              {a.feed.map((e) => (
                <li key={e.id} className="flex flex-wrap gap-x-2">
                  <span className="text-fg-muted">{dateTime(e.at)}</span>
                  <span>{tOptional(`mgr.act.kind.${e.kind}`) ?? e.kind}</span>
                  <span className="text-fg-muted">{tOptional(`mgr.type.${e.recordType}`) ?? e.recordType}</span>
                  {e.readable ? <span className="font-medium">{e.recordName ?? ''}</span> : <span className="italic text-fg-muted">{t('mgr.act.hidden')}</span>}
                </li>
              ))}
            </ol>
          )}
        </section>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------ reassignment
function ReassignTab() {
  const board = useBoard('today');
  const [from, setFrom] = useState<string | null>(null);
  const preview = useReassignPreview(from);
  const [to, setTo] = useState<string | undefined>(undefined);
  const [types, setTypes] = useState<RecordKind[]>([]);
  const [openOnly, setOpenOnly] = useState(true);
  const move = useReassign();
  const { toast } = useToast();
  const people = (board.data?.people ?? []).map((p) => ({ value: p.user.id, label: p.user.displayName }));
  const p = preview.data;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start gap-3 rounded-card border border-line bg-surface p-4">
        <UserMinus aria-hidden size={18} className="mt-0.5 text-fg-muted" />
        <div className="min-w-48 flex-1">
          <p className="m-0 font-semibold">{t('mgr.ra.handover')}</p>
          <p className="m-0 text-sm text-fg-muted">{t('mgr.ra.handoverLead')}</p>
        </div>
        <Link href="/manager/handover" className="text-sm font-medium" data-testid="handover-link">{t('mgr.ra.handover')}</Link>
      </div>
      <form method="post" className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4" onSubmit={(e) => {
        e.preventDefault();
        if (!from || !to || types.length === 0) return;
        move.mutateAsync({ from, to, types, openOnly }).then((r) => {
          toast({ kind: 'success', title: r.total === 0 ? t('mgr.ra.nothing') : t('mgr.ra.done', { n: String(r.total) }) });
          setTypes([]);
        }, (err: unknown) => { toast({ kind: 'error', title: errorText(err) }); });
      }}>
        <p className="m-0 text-sm text-fg-muted">{t('mgr.ra.lead')}</p>
        <Field label={t('mgr.ra.from')}>
          <Combobox value={from} onValueChange={(v) => { setFrom(v); setTo(undefined); setTypes([]); }} options={people} placeholder={t('mgr.ra.pick')} searchPlaceholder={t('mgr.ra.pick')} emptyText={t('common.noResults')} aria-label={t('mgr.ra.from')} />
        </Field>
        {from && preview.isError ? <Alert kind="error">{errorText(preview.error)}</Alert> : null}
        {from && !p && !preview.isError ? <Skeleton className="h-24 w-full" /> : null}
        {p ? (
          <>
            <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
              <legend className="mb-1 text-sm font-medium">{t('mgr.ra.types')}</legend>
              {p.types.map((x) => (
                <label key={x.type} className="flex items-center gap-2 text-sm">
                  <Checkbox checked={types.includes(x.type)} onCheckedChange={(v) => { setTypes(v === true ? [...types, x.type] : types.filter((y) => y !== x.type)); }} data-testid={`ra-type-${x.type}`} />
                  <span className="flex-1">{t(`mgr.type.${x.type}`)}</span>
                  <span className="text-xs text-fg-muted">{t('mgr.ra.count', { open: String(x.open), closed: String(x.closed) })}</span>
                </label>
              ))}
            </fieldset>
            {p.outOfScope > 0 ? <p className="m-0 text-xs text-fg-muted">{t('mgr.ra.outOfScope', { n: String(p.outOfScope) })}</p> : null}
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={openOnly} onCheckedChange={(v) => { setOpenOnly(v === true); }} data-testid="ra-open-only" />
              {t('mgr.ra.openOnly')}
            </label>
            <Field label={t('mgr.ra.to')}>
              <Select value={to} onValueChange={setTo} options={p.candidates.map((c) => ({ value: c.id, label: c.displayName }))} placeholder={t('mgr.ra.pick')} aria-label={t('mgr.ra.to')} />
            </Field>
            <div><Button type="submit" loading={move.isPending} disabled={!to || types.length === 0} data-testid="ra-submit">{t('mgr.ra.submit')}</Button></div>
          </>
        ) : null}
      </form>
    </div>
  );
}
