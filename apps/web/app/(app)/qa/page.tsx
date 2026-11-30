'use client';

import { Alert, Badge, Button, Checkbox, Dialog, DialogContent, DialogFooter, EmptyState, ErrorState, Field, IconButton, Input, Select, Skeleton, Tabs, TabsList, TabsTrigger, useToast } from '@flexa/ui';
import { ClipboardCheck, Pencil, Plus, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { useApp } from '../../../lib/app-context';
import { errorText } from '../../../lib/catalog';
import { useEvaluations, useQaForms, useQaSummary, useSample, useSaveQaForm, type QaBox, type QaForm, type QaFormDraft } from '../../../lib/dialer-qa';
import { dateTime, formatNumber } from '../../../lib/format';
import { t } from '../../../lib/i18n';
import { PageContainer } from '../../_components/app-shell';

// Call quality (CC-17, docs/p11-plan.md §26–27): what to evaluate, what was scored, the agent's own results, forms
// (Admin) and a summary per agent. Scope (A35) is the API's.

type Tab = QaBox | 'forms' | 'summary';
const STATUS_TONE = { pending: 'info', completed: 'success', acknowledged: 'neutral' } as const;

export default function QaPage() {
  const { can, nav } = useApp();
  const manage = can('call_qa.evaluation.manage');
  const read = can('call_qa.evaluation.read') || manage;
  const tabs: Tab[] = [
    ...(manage ? (['todo'] as const) : []),
    ...(read ? (['done'] as const) : []),
    ...(can('call_center.call.place') ? (['mine'] as const) : []),
    ...(manage ? (['forms'] as const) : []),
    ...(read ? (['summary'] as const) : []),
  ];
  const [tab, setTab] = useState<Tab | null>(null);
  const [sampling, setSampling] = useState(false);
  if (!nav) return null;
  const current = tab && tabs.includes(tab) ? tab : tabs[0];
  return (
    <PageContainer wide>
      <div className="mb-4 flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="m-0 font-display text-xl font-bold">{t('qa.title')}</h1>
          <p className="m-0 mt-1 text-sm text-fg-muted">{t('qa.lead')}</p>
        </div>
        {manage ? <Button icon={<Plus aria-hidden size={16} />} onClick={() => { setSampling(true); }} data-testid="qa-sample">{t('qa.sample')}</Button> : null}
      </div>
      {!current ? <EmptyState icon={ClipboardCheck} title={t('qa.title')} description={t('error.FORBIDDEN')} /> : (
        <>
          <Tabs value={current} onValueChange={(v) => { setTab(v as Tab); }}>
            <TabsList label={t('qa.title')} className="mb-4 overflow-x-auto">
              {tabs.map((x) => <TabsTrigger key={x} value={x} aria-controls="qa-panel">{t(`qa.tab.${x}`)}</TabsTrigger>)}
            </TabsList>
          </Tabs>
          <div id="qa-panel" role="tabpanel" aria-label={t(`qa.tab.${current}`)}>
            {current === 'forms' ? <Forms /> : current === 'summary' ? <Summary /> : <Evaluations key={current} box={current} />}
          </div>
        </>
      )}
      {sampling ? <SampleDialog onClose={() => { setSampling(false); }} /> : null}
    </PageContainer>
  );
}

function Evaluations({ box }: { box: QaBox }) {
  const list = useEvaluations(box);
  if (list.isError) return <ErrorState title={errorText(list.error)} retryLabel={t('common.retry')} onRetry={() => { void list.refetch(); }} />;
  if (!list.data) return <Skeleton className="h-40 w-full" />;
  if (list.data.data.length === 0) return <EmptyState icon={ClipboardCheck} title={t(`qa.tab.${box}`)} description={t('qa.empty')} />;
  return (
    <div className="overflow-x-auto rounded-card border border-line bg-surface">
      <table className="w-full min-w-[640px] text-left text-sm" data-testid="qa-list">
        <caption className="sr-only">{t(`qa.tab.${box}`)}</caption>
        <thead className="text-xs text-fg-muted">
          <tr className="border-b border-line">
            <th scope="col" className="px-3 py-2 font-medium">{t('qa.col.agent')}</th>
            <th scope="col" className="py-2 pr-3 font-medium">{t('qa.col.call')}</th>
            <th scope="col" className="py-2 pr-3 font-medium">{t('qa.col.form')}</th>
            <th scope="col" className="py-2 pr-3 font-medium">{t('qa.col.score')}</th>
            <th scope="col" className="py-2 pr-3 font-medium">{t('qa.col.status')}</th>
            <th scope="col" className="py-2 pr-3"><span className="sr-only">{t('qa.open')}</span></th>
          </tr>
        </thead>
        <tbody>
          {list.data.data.map((e) => (
            <tr key={e.id} className="border-b border-line last:border-0" data-testid="qa-row">
              <th scope="row" className="px-3 py-2 text-left font-semibold">{e.agent.displayName}</th>
              <td className="py-2 pr-3">{e.call.startedAt ? dateTime(e.call.startedAt) : '–'}</td>
              <td className="py-2 pr-3">{e.form.name}</td>
              <td className="py-2 pr-3 tabular-nums">
                {e.score === null ? '–' : formatNumber(e.score, { maximumFractionDigits: 1 })}
                {e.criticalFailed ? <Badge tone="danger" className="ml-2">{t('qa.critical')}</Badge> : null}
              </td>
              <td className="py-2 pr-3"><Badge tone={STATUS_TONE[e.status]}>{t(`qa.status.${e.status}`)}</Badge></td>
              <td className="py-2 pr-3 text-right"><Link href={`/qa/evaluations/${e.id}`} className="font-medium" data-testid="qa-open">{t('qa.open')}<span className="sr-only">: {e.agent.displayName}</span></Link></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Summary() {
  const s = useQaSummary(true);
  if (!s.data) return <Skeleton className="h-32 w-full" />;
  if (s.data.data.length === 0) return <EmptyState icon={ClipboardCheck} title={t('qa.tab.summary')} description={t('qa.empty')} />;
  return (
    <div className="overflow-x-auto rounded-card border border-line bg-surface">
      <table className="w-full text-left text-sm" data-testid="qa-summary">
        <caption className="sr-only">{t('qa.tab.summary')}</caption>
        <thead className="text-xs text-fg-muted">
          <tr className="border-b border-line">
            <th scope="col" className="px-3 py-2 font-medium">{t('qa.col.agent')}</th>
            <th scope="col" className="py-2 pr-3 font-medium">{t('qa.summary.evaluations')}</th>
            <th scope="col" className="py-2 pr-3 font-medium">{t('qa.summary.avg')}</th>
            <th scope="col" className="py-2 pr-3 font-medium">{t('qa.summary.critical')}</th>
          </tr>
        </thead>
        <tbody>
          {s.data.data.map((r) => (
            <tr key={r.agent.id} className="border-b border-line last:border-0">
              <th scope="row" className="px-3 py-2 text-left font-semibold">{r.agent.displayName}</th>
              <td className="py-2 pr-3 tabular-nums">{r.evaluations}</td>
              <td className="py-2 pr-3 tabular-nums">{r.avgScore === null ? '–' : formatNumber(r.avgScore, { maximumFractionDigits: 1 })}</td>
              <td className="py-2 pr-3 tabular-nums">{r.criticalFails}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SampleDialog({ onClose }: { onClose: () => void }) {
  const forms = useQaForms();
  const sample = useSample();
  const { toast } = useToast();
  const today = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
  const [v, setV] = useState({ formId: '', from: weekAgo, until: today, perAgent: 3, minTalkSec: 30 });
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={t('qa.sample.title')} closeLabel={t('common.close')}>
        <form method="post" className="flex flex-col gap-3" onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          sample.mutateAsync(v).then((r) => { toast({ kind: 'success', title: t('qa.sample.done', { n: r.created }) }); onClose(); }, (err: unknown) => { setError(errorText(err)); });
        }}>
          {error ? <Alert kind="error">{error}</Alert> : null}
          <Field label={t('qa.sample.form')}>
            <Select value={v.formId || undefined} onValueChange={(x) => { setV({ ...v, formId: x }); }} options={(forms.data?.data ?? []).filter((f) => f.active).map((f) => ({ value: f.id, label: f.name }))} aria-label={t('qa.sample.form')} />
          </Field>
          <div className="grid grid-cols-2 gap-2">
            <Field label={t('qa.sample.from')}><Input type="date" value={v.from} onChange={(e) => { setV({ ...v, from: e.target.value }); }} required /></Field>
            <Field label={t('qa.sample.until')}><Input type="date" value={v.until} onChange={(e) => { setV({ ...v, until: e.target.value }); }} required /></Field>
            <Field label={t('qa.sample.perAgent')}><Input type="number" min={1} max={50} value={String(v.perAgent)} onChange={(e) => { setV({ ...v, perAgent: Number(e.target.value) }); }} /></Field>
            <Field label={t('qa.sample.minTalk')}><Input type="number" min={0} value={String(v.minTalkSec)} onChange={(e) => { setV({ ...v, minTalkSec: Number(e.target.value) }); }} /></Field>
          </div>
          <DialogFooter><Button type="submit" loading={sample.isPending} disabled={!v.formId} data-testid="qa-sample-submit">{t('qa.sample.submit')}</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ------------------------------------------------------------------ forms (Admin)
const blankCriterion = (n: number): QaFormDraft['sections'][number]['criteria'][number] => ({ key: `c${String(n)}`, label: '', weight: 1, type: 'scale', max: 5, critical: false });

function Forms() {
  const forms = useQaForms();
  const [editing, setEditing] = useState<QaForm | 'new' | null>(null);
  if (!forms.data) return <Skeleton className="h-32 w-full" />;
  return (
    <section aria-label={t('qa.tab.forms')} className="flex flex-col gap-3">
      <div><Button icon={<Plus aria-hidden size={16} />} onClick={() => { setEditing('new'); }} data-testid="qa-form-new">{t('qa.form.new')}</Button></div>
      {forms.data.data.length === 0 ? <p className="m-0 text-sm text-fg-muted">{t('qa.form.empty')}</p> : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0" data-testid="qa-forms">
          {forms.data.data.map((f) => (
            <li key={f.id} className="flex items-center gap-2 rounded-card border border-line bg-surface p-3 text-sm">
              <span className="flex-1 font-semibold">{f.name}</span>
              <Badge tone="neutral">{t('qa.form.version', { n: String(f.version) })}</Badge>
              {f.active ? <Badge tone="success">{t('qa.form.active')}</Badge> : null}
              <IconButton size="sm" label={t('qa.form.edit', { name: f.name })} onClick={() => { setEditing(f); }}><Pencil aria-hidden size={14} /></IconButton>
            </li>
          ))}
        </ul>
      )}
      {editing ? <FormEditor key={editing === 'new' ? 'new' : editing.id} form={editing === 'new' ? null : editing} onClose={() => { setEditing(null); }} /> : null}
    </section>
  );
}

function FormEditor({ form, onClose }: { form: QaForm | null; onClose: () => void }) {
  const save = useSaveQaForm();
  const { toast } = useToast();
  const [v, setV] = useState<QaFormDraft>(form ? { name: form.name, active: form.active, sections: form.sections } : { name: '', active: true, sections: [{ title: '', criteria: [blankCriterion(1)] }] });
  const [error, setError] = useState<string | null>(null);
  const count = v.sections.reduce((n, s) => n + s.criteria.length, 0);
  const setSection = (i: number, s: QaFormDraft['sections'][number]) => { setV({ ...v, sections: v.sections.map((x, j) => (j === i ? s : x)) }); };
  return (
    <form method="post" className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4" data-testid="qa-form-editor" onSubmit={(e) => {
      e.preventDefault();
      setError(null);
      save.mutateAsync({ id: form?.id ?? null, version: form?.version ?? 0, body: v }).then(() => { toast({ kind: 'success', title: t('qa.form.saved') }); onClose(); }, (err: unknown) => { setError(errorText(err)); });
    }}>
      {error ? <Alert kind="error">{error}</Alert> : null}
      <Field label={t('qa.form.name')}><Input value={v.name} onChange={(e) => { setV({ ...v, name: e.target.value }); }} required maxLength={120} data-testid="qa-form-name" /></Field>
      <label className="flex items-center gap-2 text-sm"><Checkbox checked={v.active !== false} onCheckedChange={(x) => { setV({ ...v, active: x === true }); }} />{t('qa.form.active')}</label>
      {v.sections.map((s, i) => (
        <fieldset key={i} className="m-0 flex flex-col gap-2 rounded-card border border-line p-3">
          <legend className="px-1 text-sm font-medium">{`${t('qa.form.section')} ${String(i + 1)}`}</legend>
          <Field label={t('qa.form.section')}><Input value={s.title} onChange={(e) => { setSection(i, { ...s, title: e.target.value }); }} required maxLength={120} /></Field>
          {s.criteria.map((c, k) => {
            const setC = (next: typeof c) => { setSection(i, { ...s, criteria: s.criteria.map((x, j) => (j === k ? next : x)) }); };
            return (
              <div key={k} className="grid grid-cols-2 items-end gap-2 md:grid-cols-6" data-testid="qa-criterion">
                <Field label={t('qa.form.label')} className="col-span-2"><Input value={c.label} onChange={(e) => { setC({ ...c, label: e.target.value }); }} required maxLength={200} /></Field>
                <Field label={t('qa.form.key')}><Input value={c.key} onChange={(e) => { setC({ ...c, key: e.target.value }); }} required pattern="[a-z][a-z0-9_]{0,39}" /></Field>
                <Field label={t('qa.form.weight')}><Input type="number" min={1} max={100} value={String(c.weight)} onChange={(e) => { setC({ ...c, weight: Number(e.target.value) }); }} /></Field>
                <Field label={t('qa.form.type')}>
                  <Select value={c.type} onValueChange={(x) => { setC({ ...c, type: x as typeof c.type, max: x === 'yes_no' ? 1 : (c.max ?? 5) }); }}
                    options={[{ value: 'scale', label: t('qa.form.type.scale') }, { value: 'yes_no', label: t('qa.form.type.yes_no') }]} aria-label={t('qa.form.type')} />
                </Field>
                <div className="flex items-center gap-2">
                  {c.type === 'scale' ? (
                    <Field label={t('qa.form.max')}><Input type="number" min={1} max={10} value={String(c.max ?? 5)} onChange={(e) => { setC({ ...c, max: Number(e.target.value) }); }} className="w-16" /></Field>
                  ) : null}
                  <label className="flex items-center gap-1 text-xs"><Checkbox checked={c.critical === true} onCheckedChange={(x) => { setC({ ...c, critical: x === true }); }} />{t('qa.form.critical')}</label>
                  <IconButton size="sm" label={t('qa.form.remove', { name: c.label || c.key })} disabled={s.criteria.length === 1}
                    onClick={() => { setSection(i, { ...s, criteria: s.criteria.filter((_, j) => j !== k) }); }}><Trash2 aria-hidden size={14} /></IconButton>
                </div>
              </div>
            );
          })}
          <div><Button size="sm" variant="secondary" onClick={() => { setSection(i, { ...s, criteria: [...s.criteria, blankCriterion(count + 1)] }); }}>{t('qa.form.addCriterion')}</Button></div>
        </fieldset>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" onClick={() => { setV({ ...v, sections: [...v.sections, { title: '', criteria: [blankCriterion(count + 1)] }] }); }}>{t('qa.form.addSection')}</Button>
        <Button type="submit" size="sm" loading={save.isPending} data-testid="qa-form-save">{t('qa.form.save')}</Button>
      </div>
    </form>
  );
}
