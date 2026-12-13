'use client';

import { Alert, Button, Checkbox, Field, IconButton, Input, Select, Textarea, useToast } from '@flexa/ui';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useApp } from '../../../../lib/app-context';
import { errorText } from '../../../../lib/catalog';
import { useConfigHistory, useConfigKeys, useConfigLayer, useWriteConfig, type ConfigLayer } from '../../../../lib/config';
import { t } from '../../../../lib/i18n';
import { MAX_OUTCOMES, outcomeProblem, parseReasons, withCodes, type Outcome, type OutcomeSettings } from '../../../../lib/outcome-codes';

// Settings → Telephony: when agents may call out (CC-06) and how a call is closed (CC-09, CC-10).

type Hours = { days: number[]; from: string; to: string };
const DAYS = [1, 2, 3, 4, 5, 6, 7] as const;
const FOLLOW_UPS = ['none', 'task', 'callback'] as const;

export function CallingHoursSection() {
  const layer = useConfigLayer('call_center.calling_hours', 'tenant');
  const { tenant } = useApp();
  if (!layer.data) return null;
  return (
    <section aria-labelledby="tch-title">
      <h2 id="tch-title" className="m-0 mb-1 text-base font-semibold">{t('cc.hours.title')}</h2>
      <p className="m-0 mb-2 text-sm text-fg-muted">{t('cc.hours.lead', { tz: tenant?.timezone ?? '' })}</p>
      <HoursForm key={String(layer.data.version)} layer={layer.data} />
    </section>
  );
}

function HoursForm({ layer }: { layer: ConfigLayer }) {
  const write = useWriteConfig();
  const { toast } = useToast();
  const [v, setV] = useState<Hours>(layer.effective as unknown as Hours);
  const [error, setError] = useState<string | null>(null);
  const problem = v.days.length === 0 ? t('cc.hours.noDay') : v.from && v.to && v.from >= v.to ? t('cc.hours.order') : null;
  const shown = problem ?? error;
  return (
    <form method="post" className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4" data-testid="hours-form" onSubmit={(e) => {
      e.preventDefault();
      setError(null);
      if (problem) return;
      write.mutateAsync({ key: 'call_center.calling_hours', scope: 'tenant', value: v, version: layer.version })
        .then(() => { toast({ kind: 'success', title: t('cc.hours.saved') }); }, (err: unknown) => { setError(errorText(err)); });
    }}>
      {shown ? <Alert kind="error">{shown}</Alert> : null}
      <fieldset className="m-0 flex flex-wrap gap-x-4 gap-y-2 border-0 p-0">
        <legend className="mb-1 p-0 text-sm font-semibold">{t('cc.hours.days')}</legend>
        {DAYS.map((d) => (
          <label key={d} className="inline-flex items-center gap-2 text-sm">
            <Checkbox checked={v.days.includes(d)} onCheckedChange={(on) => { setV({ ...v, days: DAYS.filter((x) => (x === d ? on === true : v.days.includes(x))) }); }} />
            {t(`settings.day.${d}`)}
          </label>
        ))}
      </fieldset>
      <div className="flex flex-wrap gap-3">
        <Field label={t('cc.hours.from')}><Input type="time" value={v.from} required className="w-32" onChange={(e) => { setV({ ...v, from: e.target.value }); }} /></Field>
        <Field label={t('cc.hours.to')}><Input type="time" value={v.to} required className="w-32" onChange={(e) => { setV({ ...v, to: e.target.value }); }} /></Field>
      </div>
      <div><Button type="submit" size="sm" disabled={problem !== null} loading={write.isPending} data-testid="hours-save">{t('common.save')}</Button></div>
    </form>
  );
}

export function OutcomesSection() {
  const layer = useConfigLayer('call_center.dispositions', 'tenant');
  if (!layer.data) return null;
  return (
    <section aria-labelledby="tout-title">
      <h2 id="tout-title" className="m-0 mb-1 text-base font-semibold">{t('cc.out.title')}</h2>
      <p className="m-0 mb-2 text-sm text-fg-muted">{t('cc.out.lead')}</p>
      <OutcomesForm key={String(layer.data.version)} layer={layer.data} />
    </section>
  );
}

type Row = Outcome & { id: number };

function OutcomesForm({ layer }: { layer: ConfigLayer }) {
  const write = useWriteConfig();
  const qc = useQueryClient();
  const { toast } = useToast();
  const saved = layer.effective as unknown as OutcomeSettings;
  const [rows, setRows] = useState<Row[]>(() => saved.codes.map((c, id) => ({ ...c, id })));
  const [wrapUp, setWrapUp] = useState(String(saved.wrapUpSeconds));
  const [reasons, setReasons] = useState(saved.breakReasons.join('\n'));
  const [error, setError] = useState<string | null>(null);
  // Every code the workspace ever had: a new outcome never takes over the calls of a removed one.
  const history = useConfigHistory('call_center.dispositions', 'tenant');
  const keys = useConfigKeys();
  const reserved = history.data && keys.data
    ? [...history.data.data, { value: keys.data.data.find((k) => k.key === 'call_center.dispositions')?.default ?? {} }]
      .flatMap((v) => ((v.value as Partial<OutcomeSettings>).codes ?? []).map((c) => c.code))
    : null;
  const patch = (id: number, p: Partial<Outcome>): void => { setRows((l) => l.map((r) => (r.id === id ? { ...r, ...p } : r))); };
  const move = (i: number, by: 1 | -1): void => {
    setRows((l) => {
      const next = [...l];
      const [row] = next.splice(i, 1);
      if (row) next.splice(i + by, 0, row);
      return next;
    });
  };

  return (
    <form method="post" className="flex flex-col gap-4 rounded-card border border-line bg-surface p-4" data-testid="outcomes-form" onSubmit={(e) => {
      e.preventDefault();
      const breakReasons = parseReasons(reasons);
      const problem = outcomeProblem(rows, breakReasons);
      setError(problem ? t(`cc.out.problem.${problem}`) : null);
      if (problem || !reserved) return;
      const codes = withCodes(rows.map(({ code, label, requiresNote, followUp }) => ({ code, label, requiresNote, followUp })), reserved);
      write.mutateAsync({ key: 'call_center.dispositions', scope: 'tenant', value: { codes, wrapUpSeconds: Number(wrapUp), breakReasons }, version: layer.version }).then(() => {
        void qc.invalidateQueries({ queryKey: ['call-center', 'dispositions'] });
        toast({ kind: 'success', title: t('cc.out.saved') });
      }, (err: unknown) => { setError(errorText(err)); });
    }}>
      <ul className="m-0 flex list-none flex-col gap-3 p-0">
        {rows.map((r, i) => {
          const name = r.label.trim() || t('cc.out.unnamed', { n: String(i + 1) });
          return (
            <li key={r.id} className="flex flex-wrap items-end gap-3 border-b border-line pb-3" data-testid="outcome-row">
              <div className="min-w-48 flex-1">
                <Field label={t('cc.out.name')}><Input value={r.label} maxLength={60} onChange={(e) => { patch(r.id, { label: e.target.value }); }} /></Field>
              </div>
              <div className="w-48">
                <Field label={t('cc.out.next')}>
                  <Select aria-label={t('cc.out.nextOf', { name })} value={r.followUp} onValueChange={(v) => { patch(r.id, { followUp: v as Outcome['followUp'] }); }}
                    options={FOLLOW_UPS.map((v) => ({ value: v, label: t(`cc.out.next.${v}`) }))} />
                </Field>
              </div>
              <label className="inline-flex h-9 items-center gap-2 text-sm">
                <Checkbox checked={r.requiresNote} onCheckedChange={(v) => { patch(r.id, { requiresNote: v === true }); }} aria-label={t('cc.out.noteOf', { name })} />
                {t('cc.out.note')}
              </label>
              <span className="flex h-9 items-center gap-1">
                <IconButton size="sm" label={t('settings.moveUp', { name })} disabled={i === 0} onClick={() => { move(i, -1); }}><ArrowUp aria-hidden size={14} /></IconButton>
                <IconButton size="sm" label={t('settings.moveDown', { name })} disabled={i === rows.length - 1} onClick={() => { move(i, 1); }}><ArrowDown aria-hidden size={14} /></IconButton>
                <IconButton size="sm" label={t('cc.out.remove', { name })} disabled={rows.length === 1} onClick={() => { setRows((l) => l.filter((x) => x.id !== r.id)); }}><Trash2 aria-hidden size={14} /></IconButton>
              </span>
            </li>
          );
        })}
      </ul>
      <div>
        <Button type="button" size="sm" variant="secondary" icon={<Plus aria-hidden size={14} />} disabled={rows.length >= MAX_OUTCOMES} data-testid="outcome-add"
          onClick={() => { setRows((l) => [...l, { id: Math.max(...l.map((x) => x.id)) + 1, code: '', label: '', requiresNote: false, followUp: 'none' }]); }}>
          {t('cc.out.add')}
        </Button>
      </div>
      <p className="m-0 text-xs text-fg-muted">{t('cc.out.removeHint')}</p>
      <Field label={t('config.prop.call_center.dispositions.wrapUpSeconds')} hint={t('cc.out.wrapUpHint')}>
        <Input type="number" min={0} max={3600} value={wrapUp} required className="max-w-32" onChange={(e) => { setWrapUp(e.target.value); }} />
      </Field>
      <Field label={t('config.prop.call_center.dispositions.breakReasons')} hint={t('cc.out.breaksHint')}>
        <Textarea rows={5} value={reasons} className="max-w-md" onChange={(e) => { setReasons(e.target.value); }} />
      </Field>
      {error ? <Alert kind="error">{error}</Alert> : null}
      <div><Button type="submit" size="sm" loading={write.isPending || !reserved} data-testid="outcomes-save">{t('common.save')}</Button></div>
    </form>
  );
}
