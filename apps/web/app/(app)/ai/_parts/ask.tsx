'use client';

import { Alert, Badge, Button, EmptyState, ErrorState, Field, IconButton, Input, Skeleton, useToast } from '@flexa/ui';
import { MessageSquareText, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useAsk, useForgetQuery, useQueries, type QueryAnswer } from '../../../../lib/ai';
import { errorText } from '../../../../lib/catalog';
import { dateTime, formatNumber } from '../../../../lib/format';
import { t } from '../../../../lib/i18n';
import { label } from '../../../../lib/reports';
import { Feedback, Figures, Narrative, Sources } from './result';

// Smart query (AIQ-01…05): a question becomes one read-only tool call with the person's rights; the answer shows the
// tool used, the engine's table, the checked narrative and its sources. History is the person's own and expires.

const STATE_TONE = { answered: 'success', not_found: 'neutral', unsupported: 'neutral', rejected: 'warning', fallback: 'warning' } as const;

export function Ask({ initial }: { initial: string | null }) {
  const ask = useAsk();
  const [question, setQuestion] = useState(initial ?? '');
  const [answer, setAnswer] = useState<QueryAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const asked = useRef(false);
  async function submit(q: string): Promise<void> {
    setError(null);
    try {
      setAnswer(await ask.mutateAsync(q));
    } catch (e) {
      setError(errorText(e));
    }
  }
  // From the command palette (`/ai?ask=…`): asked once, as if typed.
  useEffect(() => {
    if (initial && initial.trim().length >= 3 && !asked.current) {
      asked.current = true;
      void submit(initial.trim());
    }
  }, [initial]);
  return (
    <div className="flex flex-col gap-4">
      <section className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4" aria-labelledby="ai-ask-title">
        <div>
          <h2 id="ai-ask-title" className="m-0 text-base font-semibold">{t('ai.tab.ask')}</h2>
          <p className="m-0 mt-1 text-sm text-fg-muted">{t('ai.ask.lead')}</p>
        </div>
        <form method="post" className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void submit(question.trim()); }} data-testid="ai-ask-form">
          <Field label={t('ai.ask.label')} className="min-w-0 flex-1">
            <Input value={question} onChange={(e) => { setQuestion(e.target.value); }} placeholder={t('ai.ask.placeholder')} maxLength={500} minLength={3} required data-testid="ai-ask-input" />
          </Field>
          <Button type="submit" loading={ask.isPending} disabled={question.trim().length < 3} data-testid="ai-ask-submit">{t('ai.ask.submit')}</Button>
        </form>
        {error ? <Alert kind="error">{error}</Alert> : null}
        {answer ? <AnswerView answer={answer} /> : null}
      </section>
      <History onAgain={(q) => { setQuestion(q); void submit(q); }} />
    </div>
  );
}

function AnswerView({ answer }: { answer: QueryAnswer }) {
  const r = answer.result;
  return (
    <div className="flex flex-col gap-3" data-testid="ai-answer">
      {answer.plan ? (
        <p className="m-0 text-xs text-fg-muted" data-testid="ai-answer-tool">
          {answer.plan.tool === 'report' ? t('ai.ask.used.report', { dataset: answer.plan.dataset }) : t('ai.ask.used.records', { type: answer.plan.type })}
        </p>
      ) : null}
      {answer.status === 'not_found' || answer.status === 'unsupported' || answer.status === 'rejected'
        ? <div data-testid="ai-answer-status"><Alert kind="info">{t(`ai.ask.status.${answer.status}`)}</Alert></div>
        : (
          <>
            {answer.table ? <AnswerTable table={answer.table} /> : <Figures result={r} />}
            <Narrative result={r} />
            {r.packet.items.length ? <Sources result={r} /> : null}
            {r.aiGenerated ? <Feedback feature="query" targetId={answer.id} /> : null}
          </>
        )}
    </div>
  );
}

function AnswerTable({ table }: { table: NonNullable<QueryAnswer['table']> }) {
  const cell = (v: string | number | null) => (v === null ? '–' : typeof v === 'number' ? formatNumber(v, { maximumFractionDigits: 2 }) : v);
  return (
    <div className="overflow-x-auto rounded-card border border-line">
      <table className="w-full text-left text-sm" data-testid="ai-answer-table">
        <thead className="text-xs text-fg-muted">
          <tr className="border-b border-line">{table.columns.map((c) => <th key={c.key} scope="col" className="px-3 py-2 font-medium">{label(c.label, c.key)}</th>)}</tr>
        </thead>
        <tbody>
          {table.rows.map((row, i) => (
            <tr key={i} className="border-b border-line last:border-0">{row.map((v, j) => <td key={j} className="px-3 py-2 tabular-nums">{cell(v)}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function History({ onAgain }: { onAgain: (q: string) => void }) {
  const list = useQueries();
  const forget = useForgetQuery();
  const { toast } = useToast();
  const drop = (id: string | null) => { forget.mutateAsync(id).catch((e: unknown) => { toast({ kind: 'error', title: errorText(e) }); }); };
  if (list.isError) return <ErrorState title={errorText(list.error)} retryLabel={t('common.retry')} onRetry={() => { void list.refetch(); }} />;
  if (!list.data) return <Skeleton className="h-32 w-full" />;
  return (
    <section className="flex flex-col gap-2 rounded-card border border-line bg-surface p-4" aria-labelledby="ai-history-title">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <h2 id="ai-history-title" className="m-0 text-base font-semibold">{t('ai.ask.history')}</h2>
          <p className="m-0 mt-1 text-xs text-fg-muted">{t('ai.ask.historyLead', { days: list.data.retentionDays })}</p>
        </div>
        {list.data.data.length ? <Button size="sm" variant="secondary" onClick={() => { drop(null); }} data-testid="ai-history-clear">{t('ai.ask.clear')}</Button> : null}
      </div>
      {list.data.data.length === 0 ? <EmptyState icon={MessageSquareText} title={t('ai.ask.empty')} description={t('ai.ask.lead')} /> : (
        <ul className="m-0 flex list-none flex-col gap-1 p-0" data-testid="ai-history">
          {list.data.data.map((q) => (
            <li key={q.id} className="flex min-w-0 items-center gap-2 border-b border-line py-1.5 text-sm last:border-0" data-testid="ai-history-row">
              <span className="min-w-0 flex-1 truncate">{q.question}</span>
              <Badge tone={STATE_TONE[q.status]}>{t(`ai.ask.state.${q.status}`)}</Badge>
              <span className="hidden text-xs text-fg-muted sm:inline">{dateTime(q.createdAt)}</span>
              <IconButton size="sm" label={`${t('ai.ask.again')}: ${q.question}`} onClick={() => { onAgain(q.question); }}><RotateCcw aria-hidden size={14} /></IconButton>
              <IconButton size="sm" label={`${t('ai.ask.delete')}: ${q.question}`} onClick={() => { drop(q.id); }}><Trash2 aria-hidden size={14} /></IconButton>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
