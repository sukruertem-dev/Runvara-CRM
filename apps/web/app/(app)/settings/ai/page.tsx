'use client';

import { Alert, Badge, Button, Checkbox, Dialog, DialogContent, DialogFooter, ErrorState, Field, IconButton, Input, Select, Skeleton, Switch, useToast } from '@flexa/ui';
import { useQueryClient } from '@tanstack/react-query';
import { Plus, Power, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { REPORT_SCOPES, useAiStatus, useFeedbackSummary, useGlossary, useKillSwitch, useSaveGlossary, useUsageLog, type Glossary, type ReportScope } from '../../../../lib/ai';
import { request } from '../../../../lib/api';
import { useApp } from '../../../../lib/app-context';
import { errorText } from '../../../../lib/catalog';
import { ck, useConfigLayer, type ConfigLayer } from '../../../../lib/config';
import { dateTime, formatNumber } from '../../../../lib/format';
import { t } from '../../../../lib/i18n';
import { PageContainer } from '../../../_components/app-shell';
import { SettingsGate, SettingsHeader } from '../_parts/settings-nav';

// The Admin's AI screen (P12d, docs/p12-plan.md §22): whether the assistant runs and on which model, the workspace's
// kill switch, its settings and person-report policy, the glossary the prompts use, and what was asked (metadata only)
// with the feedback totals. Every change is a versioned, audited configuration write on the API side.

const FEATURES = ['day', 'summary', 'report', 'query', 'notes'] as const;
type Feature = (typeof FEATURES)[number];
type Settings = {
  enabled: boolean; features: Feature[]; modelKey: string | null; monthlyTokenLimit: number | null; language: 'auto' | 'tr' | 'en'; externalConsent: boolean;
  personReportsEnabled: boolean; personReportMaxDays: number; personReportScopes: ReportScope[]; queryHistoryDays: number;
};

export default function AiSettingsPage() {
  return (
    <PageContainer>
      <SettingsGate anyOf={['tenant.config.read']}>
        <SettingsHeader title={t('aiadm.title')} lead={t('aiadm.lead')} />
        <div className="flex flex-col gap-5">
          <StatusCard />
          <SettingsCard />
          <GlossaryCard />
          <UsageCard />
        </div>
      </SettingsGate>
    </PageContainer>
  );
}

function Card({ id, title, lead, children, testId }: { id: string; title: string; lead?: string; children: ReactNode; testId?: string }) {
  return (
    <section className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4" aria-labelledby={id} data-testid={testId}>
      <div>
        <h2 id={id} className="m-0 text-base font-semibold">{title}</h2>
        {lead ? <p className="m-0 mt-1 text-sm text-fg-muted">{lead}</p> : null}
      </div>
      {children}
    </section>
  );
}

// ------------------------------------------------------------------ status and kill switch (AI03)
function StatusCard() {
  const { can } = useApp();
  const status = useAiStatus();
  const kill = useKillSwitch();
  const { toast } = useToast();
  const [confirm, setConfirm] = useState(false);
  if (status.isError) return <ErrorState title={errorText(status.error)} retryLabel={t('common.retry')} onRetry={() => { void status.refetch(); }} />;
  if (!status.data) return <Skeleton className="h-32 w-full" />;
  const s = status.data;
  const on = s.platformEnabled && s.tenantEnabled;
  const toggle = (enabled: boolean) => {
    kill.mutateAsync(enabled).then(() => { setConfirm(false); toast({ kind: 'success', title: t(enabled ? 'aiadm.turnedOn' : 'aiadm.stopped') }); }, (e: unknown) => { toast({ kind: 'error', title: errorText(e) }); });
  };
  return (
    <Card id="ai-status" title={t('aiadm.status')} testId="ai-admin-status">
      <dl className="m-0 grid gap-3 sm:grid-cols-4">
        <div><dt className="text-xs text-fg-muted">{t('aiadm.state')}</dt><dd className="m-0 mt-1"><Badge tone={on ? 'success' : 'neutral'}>{t(on ? 'aiadm.on' : s.platformEnabled ? 'aiadm.off' : 'aiadm.platformOff')}</Badge></dd></div>
        <div><dt className="text-xs text-fg-muted">{t('aiadm.model')}</dt><dd className="m-0 mt-1 text-sm">{s.model ? `${s.model.name} · ${s.model.version}` : '–'}{s.model ? <span className="block text-xs text-fg-muted">{s.model.license}</span> : null}</dd></div>
        <div><dt className="text-xs text-fg-muted">{t('aiadm.health')}</dt><dd className="m-0 mt-1"><Badge tone={s.healthy ? 'success' : 'warning'}>{t(s.healthy ? 'aiadm.healthy' : 'aiadm.unhealthy')}</Badge></dd></div>
        <div><dt className="text-xs text-fg-muted">{t('aiadm.tokens')}</dt><dd className="m-0 mt-1 text-sm tabular-nums">{formatNumber(s.usage.monthTokens)}{s.usage.limit !== null ? ` / ${formatNumber(s.usage.limit)}` : ''}</dd></div>
      </dl>
      {can('tenant.config.manage') ? (
        <div className="flex justify-end">
          {s.tenantEnabled
            ? <Button variant="danger" icon={<Power aria-hidden size={16} />} onClick={() => { setConfirm(true); }} data-testid="ai-kill">{t('aiadm.stop')}</Button>
            : <Button icon={<Power aria-hidden size={16} />} loading={kill.isPending} onClick={() => { toggle(true); }} data-testid="ai-start">{t('aiadm.start')}</Button>}
        </div>
      ) : null}
      {confirm ? (
        <Dialog open onOpenChange={(o) => { if (!o) setConfirm(false); }}>
          <DialogContent title={t('aiadm.stop')} description={t('aiadm.stopLead')} closeLabel={t('common.close')}>
            <DialogFooter>
              <Button variant="secondary" onClick={() => { setConfirm(false); }}>{t('common.cancel')}</Button>
              <Button variant="danger" loading={kill.isPending} onClick={() => { toggle(false); }} data-testid="ai-kill-confirm">{t('aiadm.stop')}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </Card>
  );
}

// ------------------------------------------------------------------ settings and person-report policy (AIP-04, AIR-10)
function SettingsCard() {
  const layer = useConfigLayer('ai_assistant.settings', 'tenant');
  if (layer.isError) return <ErrorState title={errorText(layer.error)} retryLabel={t('common.retry')} onRetry={() => { void layer.refetch(); }} />;
  if (!layer.data) return <Skeleton className="h-64 w-full" />;
  return <SettingsForm key={layer.data.version} layer={layer.data} />;
}

function SettingsForm({ layer }: { layer: ConfigLayer }) {
  const { can } = useApp();
  const qc = useQueryClient();
  const { toast } = useToast();
  const initial = layer.effective as unknown as Settings;
  const [v, setV] = useState<Settings>(initial);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const editable = can('tenant.config.manage');
  const same = JSON.stringify(v) === JSON.stringify(initial);
  async function save(): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      await request('/v1/config/ai_assistant.settings?scope=tenant', { method: 'PUT', body: { value: v }, ifMatch: layer.version });
      await qc.invalidateQueries({ queryKey: ck.all });
      await qc.invalidateQueries({ queryKey: ['ai'] });
      toast({ kind: 'success', title: t('cat.saved') });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }
  const toggleIn = <K extends 'features' | 'personReportScopes'>(key: K, item: Settings[K][number], on: boolean) => {
    const list = v[key] as string[];
    setV({ ...v, [key]: on ? [...list, item] : list.filter((x) => x !== item) });
  };
  return (
    <Card id="ai-settings" title={t('aiadm.settings')} lead={t('aiadm.settingsLead')} testId="ai-admin-settings">
      <form method="post" className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {error ? <Alert kind="error">{error}</Alert> : null}
        <fieldset className="m-0 flex flex-wrap gap-4 border-0 p-0" disabled={!editable}>
          <legend className="mb-1 text-sm font-medium">{t('aiadm.features')}</legend>
          {FEATURES.map((f) => (
            <label key={f} className="inline-flex items-center gap-2 text-sm">
              <Checkbox checked={v.features.includes(f)} onCheckedChange={(on) => { toggleIn('features', f, on === true); }} aria-label={t(`aiadm.feature.${f}`)} />
              <span aria-hidden>{t(`aiadm.feature.${f}`)}</span>
            </label>
          ))}
        </fieldset>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label={t('aiadm.language')}>
            <Select value={v.language} disabled={!editable} aria-label={t('aiadm.language')} onValueChange={(x) => { setV({ ...v, language: x as Settings['language'] }); }}
              options={(['auto', 'tr', 'en'] as const).map((l) => ({ value: l, label: t(`aiadm.language.${l}`) }))} />
          </Field>
          <Field label={t('aiadm.monthlyLimit')} hint={t('aiadm.monthlyLimitHint')}>
            <Input type="number" min={0} disabled={!editable} value={v.monthlyTokenLimit ?? ''} onChange={(e) => { setV({ ...v, monthlyTokenLimit: e.target.value === '' ? null : Number(e.target.value) }); }} />
          </Field>
          <Field label={t('aiadm.historyDays')}>
            <Input type="number" min={1} max={365} disabled={!editable} value={v.queryHistoryDays} onChange={(e) => { setV({ ...v, queryHistoryDays: Number(e.target.value) }); }} required />
          </Field>
        </div>
        <label className="inline-flex items-center gap-2 text-sm">
          <Switch checked={v.externalConsent} disabled={!editable} onCheckedChange={(externalConsent) => { setV({ ...v, externalConsent }); }} aria-label={t('aiadm.externalConsent')} />
          <span aria-hidden>{t('aiadm.externalConsent')}</span>
        </label>
        <p className="m-0 -mt-2 text-xs text-fg-muted">{t('aiadm.externalConsentHint')}</p>
        <div className="flex flex-col gap-3 border-t border-line pt-3">
          <h3 className="m-0 text-sm font-semibold">{t('aiadm.personReports')}</h3>
          <label className="inline-flex items-center gap-2 text-sm">
            <Switch checked={v.personReportsEnabled} disabled={!editable} onCheckedChange={(personReportsEnabled) => { setV({ ...v, personReportsEnabled }); }} aria-label={t('aiadm.personReportsEnabled')} />
            <span aria-hidden>{t('aiadm.personReportsEnabled')}</span>
          </label>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label={t('aiadm.maxDays')}>
              <Input type="number" min={1} max={366} disabled={!editable} value={v.personReportMaxDays} onChange={(e) => { setV({ ...v, personReportMaxDays: Number(e.target.value) }); }} required />
            </Field>
          </div>
          <fieldset className="m-0 flex flex-wrap gap-4 border-0 p-0" disabled={!editable}>
            <legend className="mb-1 text-sm font-medium">{t('ai.report.scope')}</legend>
            {REPORT_SCOPES.map((x) => (
              <label key={x} className="inline-flex items-center gap-2 text-sm">
                <Checkbox checked={v.personReportScopes.includes(x)} onCheckedChange={(on) => { toggleIn('personReportScopes', x, on === true); }} aria-label={t(`ai.report.scope.${x}`)} />
                <span aria-hidden>{t(`ai.report.scope.${x}`)}</span>
              </label>
            ))}
          </fieldset>
        </div>
        {editable ? <div className="flex justify-end"><Button type="submit" disabled={same || v.personReportScopes.length === 0} loading={saving} data-testid="ai-settings-save">{t('common.save')}</Button></div> : null}
      </form>
    </Card>
  );
}

// ------------------------------------------------------------------ glossary (AIP-04, AI02)
function GlossaryCard() {
  const glossary = useGlossary();
  if (glossary.isError) return <ErrorState title={errorText(glossary.error)} retryLabel={t('common.retry')} onRetry={() => { void glossary.refetch(); }} />;
  if (!glossary.data) return <Skeleton className="h-32 w-full" />;
  return <GlossaryForm key={JSON.stringify(glossary.data.entries)} initial={glossary.data.entries} />;
}

function GlossaryForm({ initial }: { initial: Glossary['entries'] }) {
  const { can } = useApp();
  const save = useSaveGlossary();
  const { toast } = useToast();
  const [rows, setRows] = useState(initial);
  const editable = can('tenant.config.manage');
  const same = JSON.stringify(rows) === JSON.stringify(initial);
  return (
    <Card id="ai-glossary" title={t('aiadm.glossary')} lead={t('aiadm.glossaryLead')} testId="ai-admin-glossary">
      <form method="post" className="flex flex-col gap-2" onSubmit={(e) => {
        e.preventDefault();
        save.mutateAsync(rows.filter((r) => r.term.trim() && r.meaning.trim())).then(() => { toast({ kind: 'success', title: t('cat.saved') }); }, (err: unknown) => { toast({ kind: 'error', title: errorText(err) }); });
      }}>
        {rows.map((r, i) => (
          <div key={i} className="grid grid-cols-[1fr_2fr_auto] items-end gap-2">
            <Field label={t('aiadm.term')}><Input value={r.term} maxLength={80} disabled={!editable} onChange={(e) => { setRows(rows.map((x, j) => (j === i ? { ...x, term: e.target.value } : x))); }} /></Field>
            <Field label={t('aiadm.meaning')}><Input value={r.meaning} maxLength={300} disabled={!editable} onChange={(e) => { setRows(rows.map((x, j) => (j === i ? { ...x, meaning: e.target.value } : x))); }} /></Field>
            {editable ? <IconButton label={`${t('common.delete')}: ${r.term}`} onClick={() => { setRows(rows.filter((_, j) => j !== i)); }}><Trash2 aria-hidden size={16} /></IconButton> : <span />}
          </div>
        ))}
        {editable ? (
          <div className="flex flex-wrap justify-between gap-2">
            <Button type="button" variant="secondary" size="sm" icon={<Plus aria-hidden size={14} />} onClick={() => { setRows([...rows, { term: '', meaning: '' }]); }} data-testid="ai-glossary-add">{t('aiadm.addTerm')}</Button>
            <Button type="submit" disabled={same} loading={save.isPending} data-testid="ai-glossary-save">{t('common.save')}</Button>
          </div>
        ) : null}
      </form>
    </Card>
  );
}

// ------------------------------------------------------------------ usage (metadata only) and feedback (AI13, AI15)
function UsageCard() {
  const [days, setDays] = useState(30);
  const usage = useUsageLog(days);
  const feedback = useFeedbackSummary();
  if (usage.isError) return <ErrorState title={errorText(usage.error)} retryLabel={t('common.retry')} onRetry={() => { void usage.refetch(); }} />;
  if (!usage.data) return <Skeleton className="h-48 w-full" />;
  const u = usage.data;
  return (
    <Card id="ai-usage" title={t('aiadm.usage')} lead={t('aiadm.usageLead')} testId="ai-admin-usage">
      <div className="flex flex-wrap items-end gap-3">
        <Field label={t('aiadm.days')}>
          <Select value={String(days)} aria-label={t('aiadm.days')} onValueChange={(x) => { setDays(Number(x)); }} options={[7, 30, 90].map((d) => ({ value: String(d), label: t('aiadm.lastDays', { days: d }) }))} />
        </Field>
        <dl className="m-0 flex flex-wrap gap-4 text-sm">
          <div><dt className="text-xs text-fg-muted">{t('aiadm.requests')}</dt><dd className="m-0 tabular-nums">{formatNumber(u.totals.requests)}</dd></div>
          <div><dt className="text-xs text-fg-muted">{t('aiadm.withNarrative')}</dt><dd className="m-0 tabular-nums">{formatNumber(u.totals.ok)}</dd></div>
          <div><dt className="text-xs text-fg-muted">{t('aiadm.fallbacks')}</dt><dd className="m-0 tabular-nums">{formatNumber(u.totals.fallback)}</dd></div>
          <div><dt className="text-xs text-fg-muted">{t('aiadm.tokens')}</dt><dd className="m-0 tabular-nums">{formatNumber(u.totals.promptTokens + u.totals.completionTokens)}</dd></div>
        </dl>
      </div>
      {feedback.data?.data.length ? (
        <ul className="m-0 flex list-none flex-wrap gap-2 p-0" aria-label={t('aiadm.feedback')} data-testid="ai-admin-feedback">
          {feedback.data.data.map((f) => <li key={f.feature}><Badge tone="neutral">{t(`aiadm.feature.${f.feature as Feature}`)}: 👍 {f.up} · 👎 {f.down}</Badge></li>)}
        </ul>
      ) : null}
      <div className="overflow-x-auto rounded-card border border-line">
        <table className="w-full min-w-[640px] text-left text-sm">
          <caption className="sr-only">{t('aiadm.usage')}</caption>
          <thead className="text-xs text-fg-muted">
            <tr className="border-b border-line">
              <th scope="col" className="px-3 py-2 font-medium">{t('aiadm.when')}</th>
              <th scope="col" className="py-2 pr-3 font-medium">{t('aiadm.who')}</th>
              <th scope="col" className="py-2 pr-3 font-medium">{t('aiadm.feature')}</th>
              <th scope="col" className="py-2 pr-3 font-medium">{t('aiadm.outcome')}</th>
              <th scope="col" className="py-2 pr-3 font-medium">{t('aiadm.tokens')}</th>
            </tr>
          </thead>
          <tbody>
            {u.data.slice(0, 50).map((r) => (
              <tr key={r.id} className="border-b border-line last:border-0">
                <td className="px-3 py-2">{dateTime(r.at)}</td>
                <td className="py-2 pr-3">{r.user?.displayName ?? '–'}</td>
                <td className="py-2 pr-3">{t(`aiadm.feature.${r.feature as Feature}`)}</td>
                <td className="py-2 pr-3">{r.status}{r.reason ? ` · ${r.reason}` : ''}</td>
                <td className="py-2 pr-3 tabular-nums">{formatNumber(r.promptTokens + r.completionTokens)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
