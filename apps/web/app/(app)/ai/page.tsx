'use client';

import { Alert, Badge, Button, Checkbox, EmptyState, ErrorState, Field, Input, Select, Skeleton, Switch, Tabs, TabsList, TabsTrigger, useToast } from '@flexa/ui';
import { useQueryClient } from '@tanstack/react-query';
import { FileText, RefreshCw, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { REPORT_SCOPES, useAboutMe, useCreateReport, useRegenerate, useRun, useRuns, useSubjects, type ReportInput, type ReportScope, type Run } from '../../../lib/ai';
import { request } from '../../../lib/api';
import { useApp } from '../../../lib/app-context';
import { errorText } from '../../../lib/catalog';
import { ck, useConfigLayer, type ConfigLayer } from '../../../lib/config';
import { dateTime, formatDate } from '../../../lib/format';
import { t } from '../../../lib/i18n';
import { PageContainer } from '../../_components/app-shell';
import { Figures, Narrative, Sources } from './_parts/result';
import { SummaryCard } from './_parts/summary-card';

// The AI assistant (P12b, docs/p12-plan.md §11): today's summary and its morning schedule, person reports (made with
// the caller's rights; about someone else, logged for them) and what others made about the caller.

type Tab = 'summary' | 'reports' | 'about';
const TABS: readonly Tab[] = ['summary', 'reports', 'about'];

export default function AiPage() {
  const { nav } = useApp();
  const [tab, setTab] = useState<Tab>('summary');
  if (!nav) return null;
  return (
    <PageContainer wide>
      <div className="mb-4">
        <h1 className="m-0 font-display text-xl font-bold">{t('ai.title')}</h1>
        <p className="m-0 mt-1 text-sm text-fg-muted">{t('ai.lead')}</p>
      </div>
      <Tabs value={tab} onValueChange={(v) => { setTab(v as Tab); }}>
        <TabsList label={t('ai.title')} className="mb-4 overflow-x-auto">
          {TABS.map((x) => <TabsTrigger key={x} value={x} aria-controls="ai-panel" data-testid={`ai-tab-${x}`}>{t(`ai.tab.${x}`)}</TabsTrigger>)}
        </TabsList>
      </Tabs>
      <div id="ai-panel" role="tabpanel" aria-label={t(`ai.tab.${tab}`)}>
        {tab === 'summary' ? (
          <div className="flex flex-col gap-4">
            <SummaryCard />
            <ScheduleSettings />
          </div>
        ) : tab === 'reports' ? <Reports /> : <AboutMe />}
      </div>
    </PageContainer>
  );
}

// ------------------------------------------------------------------ morning schedule (AIS-06, AIS-07)
function ScheduleSettings() {
  const layer = useConfigLayer('ai_assistant.summary', 'user');
  if (layer.isError) return <ErrorState title={errorText(layer.error)} retryLabel={t('common.retry')} onRetry={() => { void layer.refetch(); }} />;
  if (!layer.data) return <Skeleton className="h-32 w-full" />;
  return <ScheduleForm key={layer.data.version} layer={layer.data} />;
}

function ScheduleForm({ layer }: { layer: ConfigLayer }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const initial = layer.effective as { enabled: boolean; time: string; email: boolean };
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const same = JSON.stringify(draft) === JSON.stringify(initial);
  async function save(): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      await request('/v1/config/ai_assistant.summary?scope=user', { method: 'PUT', body: { value: draft }, ifMatch: layer.version });
      await qc.invalidateQueries({ queryKey: ck.all });
      toast({ kind: 'success', title: t('cat.saved') });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4" aria-labelledby="ai-schedule">
      <div>
        <h2 id="ai-schedule" className="m-0 text-base font-semibold">{t('ai.settings.title')}</h2>
        <p className="m-0 mt-1 text-sm text-fg-muted">{t('ai.settings.lead')}</p>
      </div>
      <form method="post" className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void save(); }} data-testid="ai-schedule-form">
        {error ? <Alert kind="error">{error}</Alert> : null}
        <label className="inline-flex items-center gap-2 text-sm">
          <Switch checked={draft.enabled} onCheckedChange={(enabled) => { setDraft({ ...draft, enabled }); }} aria-label={t('ai.settings.enabled')} />
          <span aria-hidden>{t('ai.settings.enabled')}</span>
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('ai.settings.time')}>
            <Input type="time" value={draft.time} disabled={!draft.enabled} onChange={(e) => { setDraft({ ...draft, time: e.target.value }); }} required data-testid="ai-schedule-time" />
          </Field>
        </div>
        <label className="inline-flex items-center gap-2 text-sm">
          <Checkbox checked={draft.email} disabled={!draft.enabled} onCheckedChange={(v) => { setDraft({ ...draft, email: v === true }); }} aria-label={t('ai.settings.email')} />
          <span aria-hidden>{t('ai.settings.email')}</span>
        </label>
        <div className="flex justify-end"><Button type="submit" disabled={same || !draft.time} loading={saving} data-testid="ai-schedule-save">{t('common.save')}</Button></div>
      </form>
    </section>
  );
}

// ------------------------------------------------------------------ person reports (AIR-01…11)
function Reports() {
  const [open, setOpen] = useState<string | null>(null);
  if (open) return <RunView id={open} onBack={() => { setOpen(null); }} onOpen={setOpen} />;
  return (
    <div className="flex flex-col gap-4">
      <Builder onMade={setOpen} />
      <RunList onOpen={setOpen} />
    </div>
  );
}

const todayLocal = (): string => new Intl.DateTimeFormat('en-CA').format(new Date());

function Builder({ onMade }: { onMade: (id: string) => void }) {
  const { me } = useApp();
  const subjects = useSubjects();
  const create = useCreateReport();
  const [v, setV] = useState<ReportInput>({ subjectUserId: me.user.id, from: todayLocal(), until: todayLocal(), scope: ['tasks', 'notes'], detail: 'standard' });
  const [error, setError] = useState<string | null>(null);
  if (subjects.isError) return <ErrorState title={errorText(subjects.error)} retryLabel={t('common.retry')} onRetry={() => { void subjects.refetch(); }} />;
  if (!subjects.data) return <Skeleton className="h-40 w-full" />;
  const s = subjects.data;
  const allowed = REPORT_SCOPES.filter((x) => s.scopes.includes(x));
  const scope = v.scope.filter((x) => allowed.includes(x));
  const toggle = (x: ReportScope, on: boolean) => { setV({ ...v, scope: on ? [...scope, x] : scope.filter((y) => y !== x) }); };
  const other = v.subjectUserId !== me.user.id;
  async function submit(): Promise<void> {
    setError(null);
    try {
      const r = await create.mutateAsync({ ...v, scope });
      onMade(r.id);
    } catch (e) {
      setError(errorText(e));
    }
  }
  return (
    <section className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4" aria-labelledby="ai-builder">
      <h2 id="ai-builder" className="m-0 text-base font-semibold">{t('ai.report.new')}</h2>
      <form method="post" className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void submit(); }} data-testid="ai-report-form">
        {error ? <Alert kind="error">{error}</Alert> : null}
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label={t('ai.report.subject')}>
            <Select
              value={v.subjectUserId}
              onValueChange={(x) => { setV({ ...v, subjectUserId: x }); }}
              options={s.data.map((p) => ({ value: p.id, label: p.id === me.user.id ? t('ai.report.me', { name: p.displayName }) : p.displayName }))}
              aria-label={t('ai.report.subject')}
            />
          </Field>
          <Field label={t('ai.report.from')}><Input type="date" value={v.from} onChange={(e) => { setV({ ...v, from: e.target.value }); }} required data-testid="ai-report-from" /></Field>
          <Field label={t('ai.report.until')} hint={t('ai.report.limits', { days: s.maxDays })}>
            <Input type="date" value={v.until} onChange={(e) => { setV({ ...v, until: e.target.value }); }} required data-testid="ai-report-until" />
          </Field>
        </div>
        <fieldset className="m-0 flex flex-wrap gap-4 border-0 p-0">
          <legend className="mb-1 text-sm font-medium">{t('ai.report.scope')}</legend>
          {allowed.map((x) => (
            <label key={x} className="inline-flex items-center gap-2 text-sm">
              <Checkbox checked={scope.includes(x)} onCheckedChange={(on) => { toggle(x, on === true); }} aria-label={t(`ai.report.scope.${x}`)} />
              <span aria-hidden>{t(`ai.report.scope.${x}`)}</span>
            </label>
          ))}
        </fieldset>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label={t('ai.report.detail')}>
            <Select
              value={v.detail ?? 'standard'}
              onValueChange={(x) => { setV({ ...v, detail: x as ReportInput['detail'] }); }}
              options={(['brief', 'standard', 'detailed'] as const).map((d) => ({ value: d, label: t(`ai.report.detail.${d}`) }))}
              aria-label={t('ai.report.detail')}
            />
          </Field>
        </div>
        {other ? <p className="m-0 text-xs text-fg-muted">{t('ai.report.othersNote')}</p> : null}
        <div className="flex justify-end">
          <Button type="submit" disabled={scope.length === 0 || !v.from || !v.until} loading={create.isPending} data-testid="ai-report-create">{t('ai.report.create')}</Button>
        </div>
      </form>
    </section>
  );
}

const periodText = (p: { from: string; until: string }) => (p.from === p.until ? formatDate(p.from) : `${formatDate(p.from)} – ${formatDate(p.until)}`);
const scopeText = (s: readonly ReportScope[]) => s.map((x) => t(`ai.report.scope.${x}`)).join(', ');

function RunList({ onOpen }: { onOpen: (id: string) => void }) {
  const runs = useRuns();
  if (runs.isError) return <ErrorState title={errorText(runs.error)} retryLabel={t('common.retry')} onRetry={() => { void runs.refetch(); }} />;
  if (!runs.data) return <Skeleton className="h-32 w-full" />;
  if (runs.data.data.length === 0) return <EmptyState icon={FileText} title={t('ai.report.empty')} description={t('ai.report.emptyBody')} />;
  return (
    <div className="overflow-x-auto rounded-card border border-line bg-surface">
      <table className="w-full min-w-[560px] text-left text-sm" data-testid="ai-report-list">
        <caption className="px-3 pt-3 text-left font-semibold">{t('ai.report.list')}</caption>
        <thead className="text-xs text-fg-muted">
          <tr className="border-b border-line">
            <th scope="col" className="px-3 py-2 font-medium">{t('ai.report.col.subject')}</th>
            <th scope="col" className="py-2 pr-3 font-medium">{t('ai.report.col.period')}</th>
            <th scope="col" className="py-2 pr-3 font-medium">{t('ai.report.col.scope')}</th>
            <th scope="col" className="py-2 pr-3 font-medium">{t('ai.report.col.version')}</th>
            <th scope="col" className="py-2 pr-3 font-medium">{t('ai.report.col.created')}</th>
            <th scope="col" className="py-2 pr-3"><span className="sr-only">{t('ai.report.open')}</span></th>
          </tr>
        </thead>
        <tbody>
          {runs.data.data.map((r) => (
            <tr key={r.id} className="border-b border-line last:border-0" data-testid="ai-report-row">
              <th scope="row" className="px-3 py-2 text-left font-semibold">{r.subject.displayName}</th>
              <td className="py-2 pr-3">{periodText(r.period)}</td>
              <td className="py-2 pr-3">{scopeText(r.scope)}</td>
              <td className="py-2 pr-3 tabular-nums">{r.version}</td>
              <td className="py-2 pr-3">{dateTime(r.createdAt)}</td>
              <td className="py-2 pr-3 text-right">
                <Button variant="ghost" size="sm" onClick={() => { onOpen(r.id); }}>{t('ai.report.open')}<span className="sr-only">: {r.subject.displayName}</span></Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RunView({ id, onBack, onOpen }: { id: string; onBack: () => void; onOpen: (id: string) => void }) {
  const run = useRun(id);
  const again = useRegenerate();
  const { toast } = useToast();
  if (run.isError) return <ErrorState title={errorText(run.error)} retryLabel={t('common.retry')} onRetry={() => { void run.refetch(); }} />;
  if (!run.data) return <Skeleton className="h-64 w-full" />;
  const r: Run = run.data;
  return (
    <div className="flex flex-col gap-4" data-testid="ai-report-view">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="ghost" size="sm" onClick={onBack}>{t('ai.report.back')}</Button>
        <h2 className="m-0 min-w-0 flex-1 text-base font-semibold">{r.subject.displayName} · {periodText(r.period)}</h2>
        <Badge tone="neutral">{scopeText(r.scope)}</Badge>
        <Select
          value={r.id}
          onValueChange={onOpen}
          options={r.versions.map((v) => ({ value: v.id, label: `${t('ai.report.version', { version: v.version })} · ${dateTime(v.createdAt)}` }))}
          aria-label={t('ai.report.col.version')}
        />
        <Button
          variant="secondary" size="sm" icon={<RefreshCw aria-hidden size={14} />} loading={again.isPending} data-testid="ai-report-regenerate"
          onClick={() => { again.mutateAsync(r.id).then((n) => { onOpen(n.id); }, (e: unknown) => { toast({ kind: 'error', title: errorText(e) }); }); }}
        >
          {t('ai.report.regenerate')}
        </Button>
      </div>
      {r.hidden > 0 ? <Alert kind="warning">{t('ai.report.hidden', { count: r.hidden })}</Alert> : null}
      <Figures result={r.result} />
      <div className="rounded-card border border-line bg-surface p-4"><Narrative result={r.result} /></div>
      <Sources result={r.result} />
    </div>
  );
}

// ------------------------------------------------------------------ transparency (AIR-09)
function AboutMe() {
  const about = useAboutMe();
  if (about.isError) return <ErrorState title={errorText(about.error)} retryLabel={t('common.retry')} onRetry={() => { void about.refetch(); }} />;
  if (!about.data) return <Skeleton className="h-32 w-full" />;
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-sm text-fg-muted">{t('ai.about.lead')}</p>
      {about.data.data.length === 0 ? <EmptyState icon={ShieldCheck} title={t('ai.about.empty')} description={t('ai.about.lead')} /> : (
        <div className="overflow-x-auto rounded-card border border-line bg-surface">
          <table className="w-full min-w-[480px] text-left text-sm" data-testid="ai-about-list">
            <caption className="sr-only">{t('ai.tab.about')}</caption>
            <thead className="text-xs text-fg-muted">
              <tr className="border-b border-line">
                <th scope="col" className="px-3 py-2 font-medium">{t('ai.about.col.by')}</th>
                <th scope="col" className="py-2 pr-3 font-medium">{t('ai.report.col.period')}</th>
                <th scope="col" className="py-2 pr-3 font-medium">{t('ai.report.col.scope')}</th>
                <th scope="col" className="py-2 pr-3 font-medium">{t('ai.report.col.created')}</th>
              </tr>
            </thead>
            <tbody>
              {about.data.data.map((x) => (
                <tr key={x.id} className="border-b border-line last:border-0" data-testid="ai-about-row">
                  <th scope="row" className="px-3 py-2 text-left font-semibold">{x.requestedBy.displayName}</th>
                  <td className="py-2 pr-3">{periodText(x.period)}</td>
                  <td className="py-2 pr-3">{scopeText(x.scope)}</td>
                  <td className="py-2 pr-3">{dateTime(x.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
