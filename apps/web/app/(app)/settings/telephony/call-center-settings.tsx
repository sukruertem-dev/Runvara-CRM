'use client';

import { Alert, Badge, Button, Field, Input, Switch, useToast } from '@flexa/ui';
import { useState } from 'react';
import { useReconcileNow, useReconciliations } from '../../../../lib/call-center';
import { errorText } from '../../../../lib/catalog';
import { useConfigLayer, useWriteConfig, type ConfigLayer } from '../../../../lib/config';
import { dateTime } from '../../../../lib/format';
import { t } from '../../../../lib/i18n';
import type { TelephonyConfig } from '../../../../lib/telephony';

// Settings → Telephony, P10b (docs/p10-plan.md §11–14): the PBX connection with reconciliation runs, and the recording
// and live monitoring policies (both off for listening until the Admin turns them on; every change is versioned).

/** Connection per provider, reconcile now, the latest runs with what they found. */
export function ConnectionSection({ cfg }: { cfg: TelephonyConfig }) {
  const runs = useReconciliations();
  const now = useReconcileNow();
  const { toast } = useToast();
  return (
    <section aria-labelledby="tc-title">
      <h2 id="tc-title" className="m-0 mb-1 text-base font-semibold">{t('cc.conn.title')}</h2>
      <p className="m-0 mb-2 text-sm text-fg-muted">{t('cc.conn.lead')}</p>
      <ul className="m-0 flex list-none flex-col gap-2 p-0" data-testid="connection-list">
        {cfg.providers.map((p) => (
          <li key={p.id} className="flex flex-wrap items-center gap-2 rounded-card border border-line bg-surface p-3 text-sm">
            <span className="flex-1 font-semibold">{p.name}</span>
            <Badge tone={p.connection === 'connected' ? 'success' : 'danger'}>{t(`cc.conn.${p.connection}`)}</Badge>
            <span className="text-xs text-fg-muted">{p.lastReconciledAt ? t('cc.conn.last', { when: dateTime(p.lastReconciledAt) }) : t('cc.conn.never')}</span>
            <Button size="sm" variant="secondary" loading={now.isPending} disabled={p.status !== 'active'} data-testid="reconcile-now"
              onClick={() => { now.mutateAsync(p.id).then((r) => { toast(r.error ? { kind: 'error', title: r.error } : { kind: 'success', title: t('cc.conn.done', { n: String(r.cdrCount) }) }); }, (e: unknown) => { toast({ kind: 'error', title: errorText(e) }); }); }}>
              {t('cc.conn.reconcile')}
            </Button>
          </li>
        ))}
      </ul>
      {runs.data && runs.data.data.length > 0 ? (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left text-sm" data-testid="reconciliation-runs">
            <caption className="sr-only">{t('cc.conn.runs')}</caption>
            <thead className="text-xs text-fg-muted">
              <tr>
                <th scope="col" className="py-1 pr-3 font-medium">{t('cc.conn.when')}</th>
                <th scope="col" className="py-1 pr-3 font-medium">{t('cc.conn.trigger')}</th>
                <th scope="col" className="py-1 pr-3 font-medium">{t('cc.conn.cdr')}</th>
                <th scope="col" className="py-1 pr-3 font-medium">{t('cc.conn.created')}</th>
                <th scope="col" className="py-1 pr-3 font-medium">{t('cc.conn.completed')}</th>
                <th scope="col" className="py-1 pr-3 font-medium">{t('cc.conn.merged')}</th>
                <th scope="col" className="py-1 font-medium">{t('cc.conn.mismatches')}</th>
              </tr>
            </thead>
            <tbody>
              {runs.data.data.slice(0, 10).map((r) => (
                <tr key={r.id} className="border-t border-line">
                  <td className="py-1 pr-3">{dateTime(r.ranAt)}</td>
                  <td className="py-1 pr-3">{t(`cc.conn.trigger.${r.trigger}`)}</td>
                  <td className="py-1 pr-3 tabular-nums">{r.error ? <span className="text-danger">{r.error}</span> : r.cdrCount}</td>
                  <td className="py-1 pr-3 tabular-nums">{r.createdCalls}</td>
                  <td className="py-1 pr-3 tabular-nums">{r.completedCalls}</td>
                  <td className="py-1 pr-3 tabular-nums">{r.mergedManual}</td>
                  <td className="py-1 tabular-nums">{r.mismatches.length}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

type Recording = { record: boolean; announce: boolean; retentionDays: number; listenTeam: boolean; listenOwn: boolean };
type Monitoring = { enabled: boolean; notifyAgent: boolean };

/** Recording and monitoring policies (CC-12, CC-13, A30/A31 policies). */
export function PoliciesSection() {
  const rec = useConfigLayer('call_center.recording_policy', 'tenant');
  const mon = useConfigLayer('call_center.monitoring_policy', 'tenant');
  if (!rec.data || !mon.data) return null;
  return (
    <section aria-labelledby="tpol-title">
      <h2 id="tpol-title" className="m-0 mb-1 text-base font-semibold">{t('cc.pol.title')}</h2>
      <p className="m-0 mb-2 text-sm text-fg-muted">{t('cc.pol.lead')}</p>
      <PolicyForm key={`${String(rec.data.version)}.${String(mon.data.version)}`} rec={rec.data} mon={mon.data} />
    </section>
  );
}

function PolicyForm({ rec, mon }: { rec: ConfigLayer; mon: ConfigLayer }) {
  const write = useWriteConfig();
  const { toast } = useToast();
  const [r, setR] = useState<Recording>(rec.effective as unknown as Recording);
  const [m, setM] = useState<Monitoring>(mon.effective as unknown as Monitoring);
  const [error, setError] = useState<string | null>(null);
  const toggle = (k: keyof Recording, label: string) => (
    <label className="flex items-center gap-2 text-sm">
      <Switch checked={r[k] === true} onCheckedChange={(v) => { setR({ ...r, [k]: v }); }} aria-label={label} data-testid={`pol-${k}`} />
      {label}
    </label>
  );
  return (
    <form method="post" className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4" onSubmit={(e) => {
      e.preventDefault();
      setError(null);
      void (async () => {
        try {
          await write.mutateAsync({ key: 'call_center.recording_policy', scope: 'tenant', value: r, version: rec.version });
          await write.mutateAsync({ key: 'call_center.monitoring_policy', scope: 'tenant', value: { enabled: m.enabled, notifyAgent: true }, version: mon.version });
          toast({ kind: 'success', title: t('cc.pol.saved') });
        } catch (err) {
          setError(errorText(err));
        }
      })();
    }}>
      {error ? <Alert kind="error">{error}</Alert> : null}
      {toggle('record', t('cc.pol.record'))}
      {toggle('announce', t('cc.pol.announce'))}
      <Field label={t('cc.pol.retention')}>
        <Input type="number" min={1} max={3650} value={String(r.retentionDays)} onChange={(e) => { setR({ ...r, retentionDays: Number(e.target.value) }); }} required className="max-w-32" />
      </Field>
      {toggle('listenTeam', t('cc.pol.listenTeam'))}
      {toggle('listenOwn', t('cc.pol.listenOwn'))}
      <label className="flex items-center gap-2 text-sm">
        <Switch checked={m.enabled} onCheckedChange={(v) => { setM({ ...m, enabled: v }); }} aria-label={t('cc.pol.monitoring')} data-testid="pol-monitoring" />
        {t('cc.pol.monitoring')}
      </label>
      <p className="m-0 text-xs text-fg-muted">{t('cc.pol.notice')}</p>
      <div><Button type="submit" size="sm" loading={write.isPending} data-testid="pol-save">{t('common.save')}</Button></div>
    </form>
  );
}

type Thresholds = { thresholdSeconds: number; fcrHours: number; attributionDays: number };

/** Call measure thresholds (call_center.service_level, B146): the wallboard and the call reports read the same values. */
export function ServiceLevelSection() {
  const layer = useConfigLayer('call_center.service_level', 'tenant');
  if (!layer.data) return null;
  return (
    <section aria-labelledby="tsl-title">
      <h2 id="tsl-title" className="m-0 mb-1 text-base font-semibold">{t('cc.sl.title')}</h2>
      <p className="m-0 mb-2 text-sm text-fg-muted">{t('cc.sl.lead')}</p>
      <ThresholdForm key={String(layer.data.version)} layer={layer.data} />
    </section>
  );
}

function ThresholdForm({ layer }: { layer: ConfigLayer }) {
  const write = useWriteConfig();
  const { toast } = useToast();
  const [v, setV] = useState<Thresholds>(layer.effective as unknown as Thresholds);
  const [error, setError] = useState<string | null>(null);
  const num = (k: keyof Thresholds, label: string, max: number) => (
    <Field label={label}>
      <Input type="number" min={1} max={max} value={String(v[k])} onChange={(e) => { setV({ ...v, [k]: Number(e.target.value) }); }} required className="max-w-32" data-testid={`sl-${k}`} />
    </Field>
  );
  return (
    <form method="post" className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4" onSubmit={(e) => {
      e.preventDefault();
      setError(null);
      write.mutateAsync({ key: 'call_center.service_level', scope: 'tenant', value: v, version: layer.version })
        .then(() => { toast({ kind: 'success', title: t('cc.sl.saved') }); }, (err: unknown) => { setError(errorText(err)); });
    }}>
      {error ? <Alert kind="error">{error}</Alert> : null}
      {num('thresholdSeconds', t('cc.sl.threshold'), 600)}
      {num('fcrHours', t('cc.sl.fcr'), 720)}
      {num('attributionDays', t('cc.sl.attribution'), 90)}
      <div><Button type="submit" size="sm" loading={write.isPending} data-testid="sl-save">{t('common.save')}</Button></div>
    </form>
  );
}
