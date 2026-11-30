'use client';

import { Alert, Button, Checkbox, Field, SegmentedControl, Select, Skeleton, Switch, useToast } from '@flexa/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError } from '../../../lib/api';
import { useApp } from '../../../lib/app-context';
import { errorText } from '../../../lib/catalog';
import { useConfigLayer, useWriteConfig, type ConfigLayer } from '../../../lib/config';
import { t } from '../../../lib/i18n';
import { PERIODS, useLeaderboard, type Period, type Ranking } from '../../../lib/manager';
import { valueText } from '../../../lib/reports';

// The leaderboard (TRK-06, docs/p11-plan.md §21): off unless the workspace turns it on; then members see their team's
// (or everyone's) ranking by one total. The Admin turns it on and picks the measures here.

type Metric = Ranking['metric'];
const METRICS: readonly Metric[] = ['wonAmount', 'wonCount', 'revenue', 'callsAnswered', 'tasksClosed'];
type Setting = { enabled: boolean; audience: 'team' | 'all'; metrics: Metric[] };

export function LeaderboardSection() {
  const { can } = useApp();
  const [period, setPeriod] = useState<Period>('month');
  const [metric, setMetric] = useState<Metric | null>(null);
  const board = useLeaderboard(metric, period);
  const off = board.error instanceof ApiError && board.error.code === 'LEADERBOARD_DISABLED';
  const admin = can('tenant.config.manage');
  if (off && !admin) return null;
  return (
    <section aria-labelledby="lb-title" className="mt-6 flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="lb-title" className="m-0 flex-1 text-base font-semibold">{t('lb.title')}</h2>
        {board.data ? (
          <>
            <Select value={board.data.metric} onValueChange={(v) => { setMetric(v as Metric); }} options={board.data.metrics.map((m) => ({ value: m, label: t(`lb.metric.${m}`) }))} aria-label={t('lb.metric')} />
            <SegmentedControl label={t('mgr.period')} value={period} onValueChange={setPeriod} options={PERIODS.map((p) => ({ value: p, label: t(`mgr.period.${p}`) }))} />
          </>
        ) : null}
      </div>
      {board.data ? <Ranks r={board.data} /> : board.isError && !off ? <Alert kind="error">{errorText(board.error)}</Alert> : !board.isError ? <Skeleton className="h-32 w-full" /> : null}
      {admin ? <Settings onSaved={() => { setMetric(null); }} /> : null}
    </section>
  );
}

function Ranks({ r }: { r: Ranking }) {
  const type = r.metric === 'wonAmount' || r.metric === 'revenue' ? 'money' : 'number';
  return (
    <>
      <p className="m-0 text-sm text-fg-muted">{t(`lb.lead.${r.audience}`)}</p>
      <ol className="m-0 flex list-none flex-col gap-1 p-0" data-testid="leaderboard">
        {r.rows.map((x) => (
          <li key={x.user.id} className={x.me ? 'flex items-center gap-3 rounded-card border border-primary bg-surface px-3 py-2' : 'flex items-center gap-3 rounded-card border border-line bg-surface px-3 py-2'}>
            <span className="w-8 text-right font-semibold tabular-nums" aria-label={t('lb.rank')}>{x.rank}</span>
            <span className="min-w-0 flex-1 truncate">{x.user.displayName}{x.me ? ` · ${t('lb.you')}` : ''}</span>
            <span className="font-semibold tabular-nums">{valueText(x.value, type, r.currency)}</span>
          </li>
        ))}
      </ol>
    </>
  );
}

function Settings({ onSaved }: { onSaved: () => void }) {
  const layer = useConfigLayer('sales_tracking.leaderboard', 'tenant');
  if (!layer.data) return null;
  return <SettingsForm key={String(layer.data.version)} layer={layer.data} onSaved={onSaved} />;
}

function SettingsForm({ layer, onSaved }: { layer: ConfigLayer; onSaved: () => void }) {
  const write = useWriteConfig();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [v, setV] = useState<Setting>(layer.effective as unknown as Setting);
  const [error, setError] = useState<string | null>(null);
  return (
    <form method="post" className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4" aria-label={t('lb.settings')} onSubmit={(e) => {
      e.preventDefault();
      setError(null);
      write.mutateAsync({ key: 'sales_tracking.leaderboard', scope: 'tenant', value: v, version: layer.version })
        .then(() => {
          // The ranking reads the setting: show the new one at once, from the first enabled measure.
          onSaved();
          void qc.invalidateQueries({ queryKey: ['leaderboard'] });
          toast({ kind: 'success', title: t('lb.saved') });
        }, (err: unknown) => { setError(errorText(err)); });
    }}>
      <p className="m-0 font-semibold">{t('lb.settings')}</p>
      {error ? <Alert kind="error">{error}</Alert> : null}
      <label className="flex items-center gap-2 text-sm">
        <Switch checked={v.enabled} onCheckedChange={(x) => { setV({ ...v, enabled: x }); }} aria-label={t('lb.enabled')} data-testid="lb-enabled" />
        {t('lb.enabled')}
      </label>
      <p className="m-0 text-xs text-fg-muted">{t('lb.notice')}</p>
      <Field label={t('lb.audience')}>
        <Select value={v.audience} onValueChange={(x) => { setV({ ...v, audience: x as Setting['audience'] }); }}
          options={[{ value: 'team', label: t('lb.audience.team') }, { value: 'all', label: t('lb.audience.all') }]} aria-label={t('lb.audience')} />
      </Field>
      <fieldset className="m-0 flex flex-col gap-1 border-0 p-0">
        <legend className="mb-1 text-sm font-medium">{t('lb.metrics')}</legend>
        {METRICS.map((m) => (
          <label key={m} className="flex items-center gap-2 text-sm">
            <Checkbox checked={v.metrics.includes(m)} onCheckedChange={(x) => { setV({ ...v, metrics: x === true ? [...v.metrics, m] : v.metrics.filter((y) => y !== m) }); }} />
            {t(`lb.metric.${m}`)}
          </label>
        ))}
      </fieldset>
      <div><Button type="submit" size="sm" loading={write.isPending} disabled={v.metrics.length === 0} data-testid="lb-save">{t('common.save')}</Button></div>
    </form>
  );
}
