'use client';

import { Alert, Button, Dialog, DialogContent, DialogFooter, Field, Input, useToast } from '@flexa/ui';
import { Sparkles } from 'lucide-react';
import { useState } from 'react';
import { useAcceptTask, useRecordSummary } from '../../../../lib/ai';
import { useApp } from '../../../../lib/app-context';
import { errorText } from '../../../../lib/catalog';
import { t } from '../../../../lib/i18n';
import { Feedback, Narrative, Sources } from './result';

/** "What happened on this record?" (AIN-01): on request, from the notes the person may read; a suggested step becomes
 *  a task only after they edit and confirm it (AIN-02). Shown while the assistant is the person's. */
export function RecordAiSummary({ type, id }: { type: string; id: string }) {
  const { nav } = useApp();
  const run = useRecordSummary();
  const [draft, setDraft] = useState<string | null>(null);
  if (!nav?.menu.some((m) => m.id === 'assistant')) return null;
  const r = run.data;
  return (
    <section className="flex flex-col gap-2 rounded-card border border-line bg-surface p-3" aria-label={t('ai.record.title')} data-testid="ai-record-summary">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="m-0 flex flex-1 items-center gap-1.5 text-sm font-semibold"><Sparkles aria-hidden size={14} />{t('ai.record.title')}</h3>
        <Button size="sm" variant="secondary" loading={run.isPending} onClick={() => { run.mutate({ type, id }); }} data-testid="ai-record-run">{t('ai.record.run')}</Button>
      </div>
      {run.isError ? <Alert kind="error">{errorText(run.error)}</Alert> : null}
      {r ? (
        <>
          <Narrative result={r} action={(text) => (
            <Button size="sm" variant="ghost" onClick={() => { setDraft(text); }} data-testid="ai-record-make-task">{t('ai.record.makeTask')}</Button>
          )} />
          <Sources result={r} />
          {r.aiGenerated ? <Feedback feature="notes" targetId={id} /> : null}
        </>
      ) : null}
      {draft !== null ? <TaskDialog type={type} id={id} initial={draft} onClose={() => { setDraft(null); }} /> : null}
    </section>
  );
}

function TaskDialog({ type, id, initial, onClose }: { type: string; id: string; initial: string; onClose: () => void }) {
  const accept = useAcceptTask();
  const { toast } = useToast();
  const [title, setTitle] = useState(initial.slice(0, 300));
  const [error, setError] = useState<string | null>(null);
  async function submit(): Promise<void> {
    setError(null);
    try {
      await accept.mutateAsync({ related: { type, id }, title: title.trim(), dueAt: null });
      toast({ kind: 'success', title: t('ai.record.created') });
      onClose();
    } catch (e) {
      setError(errorText(e));
    }
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={t('ai.record.makeTask')} description={t('ai.record.taskLead')} closeLabel={t('common.close')}>
        <form method="post" className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void submit(); }} data-testid="ai-task-form">
          {error ? <Alert kind="error">{error}</Alert> : null}
          <Field label={t('ai.record.taskTitle')}><Input value={title} onChange={(e) => { setTitle(e.target.value); }} maxLength={300} required /></Field>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>{t('common.cancel')}</Button>
            <Button type="submit" disabled={!title.trim()} loading={accept.isPending} data-testid="ai-task-create">{t('ai.record.create')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
