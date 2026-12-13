'use client';

import { Alert, Badge, Button, EmptyState, ErrorState, Field, RichTextEditor, RichTextView, SegmentedControl, Select, Skeleton, Textarea, useToast } from '@flexa/ui';
import { ClipboardCheck } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { errorText } from '../../../../../lib/catalog';
import { useAcknowledge, useEvaluation, useScore, type Evaluation } from '../../../../../lib/dialer-qa';
import { dateTime, formatNumber } from '../../../../../lib/format';
import { t } from '../../../../../lib/i18n';
import { useMentions } from '../../../../../lib/mentions';
import { PageContainer } from '../../../../_components/app-shell';
import { editorLabels } from '../../../../_components/record-parts';

// One evaluation (CC-17, docs/p11-plan.md §26–27): the evaluator scores each criterion and writes a coaching note
// (mentions reach only people who may read the evaluation); the agent reads the result, acknowledges and responds.

export default function EvaluationPage() {
  const { id } = useParams<{ id: string }>();
  const ev = useEvaluation(id);
  return (
    <PageContainer>
      <Link href="/qa" className="text-sm font-medium">{t('qa.title')}</Link>
      {ev.isError ? <><h1 className="sr-only">{t('qa.eval.title')}</h1><ErrorState title={errorText(ev.error)} retryLabel={t('common.retry')} onRetry={() => { void ev.refetch(); }} /></>
        : !ev.data ? <Skeleton className="mt-4 h-64 w-full" /> : <Body key={`${ev.data.id}.${String(ev.data.version)}`} e={ev.data} />}
    </PageContainer>
  );
}

function Body({ e }: { e: Evaluation }) {
  return (
    <>
      <div className="mb-4 mt-1 flex flex-wrap items-center gap-2">
        <h1 className="m-0 flex-1 font-display text-xl font-bold">{t('qa.eval.title')}: {e.agent.displayName}</h1>
        <Badge tone="neutral">{e.form.name}</Badge>
        <Badge tone={e.status === 'pending' ? 'info' : 'success'}>{t(`qa.status.${e.status}`)}</Badge>
      </div>
      <p className="m-0 mb-4 text-sm text-fg-muted">
        {t('qa.eval.call', { direction: t(e.call.direction === 'in' ? 'dc.call.in' : 'dc.call.out'), when: e.call.startedAt ? dateTime(e.call.startedAt) : '–', talk: String(e.call.talkSec ?? 0) })}
        {e.call.dispositionLabel ? ` · ${e.call.dispositionLabel}` : ''}
      </p>
      {e.canScore ? <ScoreForm e={e} /> : <Result e={e} />}
    </>
  );
}

function ScoreForm({ e }: { e: Evaluation }) {
  const score = useScore();
  const { toast } = useToast();
  const [answers, setAnswers] = useState<Record<string, number>>({});
  const [note, setNote] = useState<unknown>(null);
  const [error, setError] = useState<string | null>(null);
  const { config, labelOf } = useMentions(`qa/evaluations/${e.id}`, 'note', [note]);
  const all = e.form.sections.flatMap((s) => s.criteria);
  const complete = all.every((c) => answers[c.key] !== undefined);
  return (
    <form method="post" className="flex flex-col gap-4" data-testid="qa-score-form" onSubmit={(ev) => {
      ev.preventDefault();
      setError(null);
      score.mutateAsync({ id: e.id, version: e.version, body: { answers, coachingNote: note } })
        .then(() => { toast({ kind: 'success', title: t('qa.eval.scored') }); }, (err: unknown) => { setError(errorText(err)); });
    }}>
      {error ? <Alert kind="error">{error}</Alert> : null}
      {e.form.sections.map((s) => (
        <fieldset key={s.title} className="m-0 flex flex-col gap-3 rounded-card border border-line bg-surface p-4">
          <legend className="px-1 text-sm font-semibold">{s.title}</legend>
          {s.criteria.map((c) => {
            const label = `${c.label} (${t('qa.eval.weight', { n: String(c.weight) })}${c.critical ? `, ${t('qa.eval.criticalMark')}` : ''})`;
            return c.type === 'yes_no' ? (
              <div key={c.key} className="flex flex-wrap items-center gap-3 text-sm" data-testid={`qa-c-${c.key}`}>
                <span className="flex-1">{label}</span>
                <SegmentedControl label={c.label} value={answers[c.key] === undefined ? '' : String(answers[c.key])} onValueChange={(v) => { setAnswers({ ...answers, [c.key]: Number(v) }); }}
                  options={[{ value: '1', label: t('qa.eval.yes') }, { value: '0', label: t('qa.eval.no') }]} />
              </div>
            ) : (
              <Field key={c.key} label={label}>
                <Select value={answers[c.key] === undefined ? undefined : String(answers[c.key])} onValueChange={(v) => { setAnswers({ ...answers, [c.key]: Number(v) }); }}
                  options={Array.from({ length: c.max + 1 }, (_, i) => ({ value: String(i), label: String(i) }))} aria-label={c.label} data-testid={`qa-c-${c.key}`} />
              </Field>
            );
          })}
        </fieldset>
      ))}
      <Field label={t('qa.eval.coaching')}>
        <RichTextEditor aria-label={t('qa.eval.coaching')} value={null} onChange={(v) => { setNote(v.doc); }} placeholder={t('qa.eval.coachingPlaceholder')} labels={editorLabels()}
          labelOf={labelOf} {...(config ? { mentions: config } : {})} />
      </Field>
      <div><Button type="submit" loading={score.isPending} disabled={!complete} data-testid="qa-score-submit">{t('qa.eval.submit')}</Button></div>
    </form>
  );
}

function Result({ e }: { e: Evaluation }) {
  const ack = useAcknowledge();
  const { toast } = useToast();
  const [response, setResponse] = useState('');
  const { labelOf } = useMentions(`qa/evaluations/${e.id}`, 'note', [e.coachingNote]);
  if (e.status === 'pending') return <EmptyState icon={ClipboardCheck} title={t('qa.status.pending')} description={t('qa.empty')} />;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3 rounded-card border border-line bg-surface p-4" data-testid="qa-result">
        <span className="text-2xl font-bold tabular-nums">{t('qa.eval.score', { score: formatNumber(e.score ?? 0, { maximumFractionDigits: 1 }) })}</span>
        {e.criticalFailed ? <Badge tone="danger">{t('qa.critical')}</Badge> : null}
        <span className="flex-1 text-right text-xs text-fg-muted">{t('qa.eval.by', { evaluator: e.evaluator.displayName })} · {e.completedAt ? dateTime(e.completedAt) : ''}</span>
      </div>
      <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
        {e.form.sections.flatMap((s) => s.criteria).map((c) => (
          <li key={c.key} className="flex gap-2"><span className="flex-1">{c.label}</span>
            <span className="tabular-nums">{c.type === 'yes_no' ? t(e.answers[c.key] === 1 ? 'qa.eval.yes' : 'qa.eval.no') : `${String(e.answers[c.key] ?? '–')} / ${String(c.max)}`}</span>
          </li>
        ))}
      </ul>
      {e.coachingNote ? (
        <section aria-labelledby="qa-coaching" className="rounded-card border border-line bg-surface p-4">
          <h2 id="qa-coaching" className="m-0 mb-2 text-base font-semibold">{t('qa.eval.coaching')}</h2>
          <RichTextView doc={e.coachingNote} labelOf={labelOf} />
        </section>
      ) : null}
      {e.agentResponse ? <p className="m-0 text-sm"><span className="font-medium">{t('qa.eval.agentResponse')}:</span> {e.agentResponse}</p> : null}
      {e.canAcknowledge ? (
        <form method="post" className="flex flex-col gap-2" onSubmit={(ev) => {
          ev.preventDefault();
          ack.mutateAsync({ id: e.id, body: { response: response.trim() || null } }).then(() => { toast({ kind: 'success', title: t('qa.eval.acknowledged') }); }, (err: unknown) => { toast({ kind: 'error', title: errorText(err) }); });
        }}>
          <Field label={t('qa.eval.response')}><Textarea value={response} onChange={(x) => { setResponse(x.target.value); }} maxLength={4000} placeholder={t('qa.eval.responsePlaceholder')} data-testid="qa-response" /></Field>
          <div><Button type="submit" loading={ack.isPending} data-testid="qa-ack">{t('qa.eval.acknowledge')}</Button></div>
        </form>
      ) : null}
    </div>
  );
}
