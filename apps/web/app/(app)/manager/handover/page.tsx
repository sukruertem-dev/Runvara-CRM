'use client';

import { Alert, Badge, Button, Checkbox, Combobox, EmptyState, ErrorState, Field, Select, Skeleton, useToast } from '@flexa/ui';
import { UserMinus } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { useApp } from '../../../../lib/app-context';
import { errorText } from '../../../../lib/catalog';
import { dateTime } from '../../../../lib/format';
import { t, tOptional } from '../../../../lib/i18n';
import { useBoard, useHandover, useHandovers, useReassignPreview, type Handover, type RecordKind } from '../../../../lib/manager';
import { PageContainer } from '../../../_components/app-shell';

// Hand-over of a leaving member (MGR-03, docs/p11-plan.md §18, §22): the person, who receives what, what else to do,
// then the result. Records move within the caller's reassignment scope; suspending is the Admin's.

type Step = 'person' | 'receivers' | 'options' | 'done';
const STEPS: readonly Step[] = ['person', 'receivers', 'options', 'done'];
const SAME = '__default';

export default function HandoverPage() {
  const { can, nav } = useApp();
  const [step, setStep] = useState<Step>('person');
  const [user, setUser] = useState<string | null>(null);
  const [receiver, setReceiver] = useState<string | undefined>(undefined);
  const [perType, setPerType] = useState<Partial<Record<RecordKind, string>>>({});
  const [openOnly, setOpenOnly] = useState(false);
  const [remove, setRemove] = useState(false);
  const [suspend, setSuspend] = useState(false);
  const [result, setResult] = useState<Handover | null>(null);
  const board = useBoard('today');
  const preview = useReassignPreview(user);
  const run = useHandover();
  const { toast } = useToast();
  if (!nav) return null;
  if (!can('task.reassign') || !can('manager.cockpit.view')) {
    return <PageContainer><h1 className="sr-only">{t('mgr.ho.title')}</h1><EmptyState icon={UserMinus} title={t('mgr.ho.title')} description={t('error.FORBIDDEN')} /></PageContainer>;
  }
  const people = (board.data?.people ?? []).map((p) => ({ value: p.user.id, label: p.user.displayName }));
  const name = people.find((p) => p.value === user)?.label ?? '';
  const p = preview.data;
  const candidates = (p?.candidates ?? []).map((c) => ({ value: c.id, label: c.displayName }));
  const reset = () => { setStep('person'); setUser(null); setReceiver(undefined); setPerType({}); setOpenOnly(false); setRemove(false); setSuspend(false); setResult(null); };
  const submit = () => {
    if (!user || !receiver) return;
    const to: Record<string, string> = { default: receiver };
    for (const [k, v] of Object.entries(perType)) if (v) to[k] = v;
    run.mutateAsync({ userId: user, to: to as { default: string }, openOnly, removeMemberships: remove, suspend }).then((r) => { setResult(r); setStep('done'); }, (e: unknown) => { toast({ kind: 'error', title: errorText(e) }); });
  };
  return (
    <PageContainer>
      <div className="mb-4">
        <Link href="/manager" className="text-sm font-medium">{t('mgr.title')}</Link>
        <h1 className="m-0 mt-1 font-display text-xl font-bold">{t('mgr.ho.title')}</h1>
        <p className="m-0 mt-1 text-sm text-fg-muted">{t('mgr.ho.lead')}</p>
      </div>
      <ol className="m-0 mb-4 flex list-none flex-wrap gap-2 p-0 text-sm" aria-label={t('mgr.ho.title')}>
        {STEPS.map((s, i) => (
          <li key={s} aria-current={s === step ? 'step' : undefined}>
            <Badge tone={s === step ? 'info' : 'neutral'}>{`${String(i + 1)}. ${t(`mgr.ho.step.${s}`)}`}</Badge>
          </li>
        ))}
      </ol>
      <section className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4" data-testid={`handover-${step}`}>
        {step === 'person' ? (
          <>
            {board.isError ? <ErrorState title={errorText(board.error)} retryLabel={t('common.retry')} onRetry={() => { void board.refetch(); }} /> : null}
            <Field label={t('mgr.ho.user')}>
              <Combobox value={user} onValueChange={(v) => { setUser(v); setPerType({}); }} options={people} placeholder={t('mgr.ra.pick')} searchPlaceholder={t('mgr.ra.pick')}
                emptyText={t('common.noResults')} aria-label={t('mgr.ho.user')} />
            </Field>
            {user && preview.isError ? <Alert kind="error">{errorText(preview.error)}</Alert> : null}
            {user && !p && !preview.isError ? <Skeleton className="h-16 w-full" /> : null}
            {p ? (
              <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
                {p.types.map((x) => <li key={x.type}>{t(`mgr.type.${x.type}`)}: {t('mgr.ra.count', { open: String(x.open), closed: String(x.closed) })}</li>)}
                {p.outOfScope > 0 ? <li className="text-fg-muted">{t('mgr.ra.outOfScope', { n: String(p.outOfScope) })}</li> : null}
              </ul>
            ) : null}
            <div><Button disabled={!p} onClick={() => { setStep('receivers'); }} data-testid="handover-next">{t('mgr.ho.next')}</Button></div>
          </>
        ) : step === 'receivers' && p ? (
          <>
            <Field label={t('mgr.ho.default')}>
              <Select value={receiver} onValueChange={setReceiver} options={candidates} placeholder={t('mgr.ra.pick')} aria-label={t('mgr.ho.default')} />
            </Field>
            {p.types.map((x) => (
              <Field key={x.type} label={t('mgr.ho.perType', { type: t(`mgr.type.${x.type}`) })}>
                <Select value={perType[x.type] ?? SAME} onValueChange={(v) => { setPerType({ ...perType, [x.type]: v === SAME ? undefined : v }); }}
                  options={[{ value: SAME, label: t('mgr.ho.same') }, ...candidates]} aria-label={t('mgr.ho.perType', { type: t(`mgr.type.${x.type}`) })} />
              </Field>
            ))}
            <div className="flex gap-2">
              <Button variant="secondary" onClick={() => { setStep('person'); }}>{t('mgr.ho.back')}</Button>
              <Button disabled={!receiver} onClick={() => { setStep('options'); }} data-testid="handover-next">{t('mgr.ho.next')}</Button>
            </div>
          </>
        ) : step === 'options' ? (
          <>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={openOnly} onCheckedChange={(v) => { setOpenOnly(v === true); }} />{t('mgr.ho.openOnly')}
            </label>
            {can('teams.members.manage') ? (
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={remove} onCheckedChange={(v) => { setRemove(v === true); }} data-testid="handover-remove" />{t('mgr.ho.remove')}
              </label>
            ) : null}
            {can('users.manage') ? (
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={suspend} onCheckedChange={(v) => { setSuspend(v === true); }} data-testid="handover-suspend" />{t('mgr.ho.suspend')}
              </label>
            ) : <p className="m-0 text-xs text-fg-muted">{t('mgr.ho.suspendHint')}</p>}
            <Alert kind="warning">{t('mgr.ho.confirm', { name })}</Alert>
            <div className="flex gap-2">
              <Button variant="secondary" onClick={() => { setStep('receivers'); }}>{t('mgr.ho.back')}</Button>
              <Button loading={run.isPending} onClick={submit} data-testid="handover-submit">{t('mgr.ho.submit')}</Button>
            </div>
          </>
        ) : result ? (
          <>
            <Alert kind="success">{t('mgr.ho.done')}</Alert>
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm" data-testid="handover-result">
              {Object.entries(result.moved).map(([k, n]) => <li key={k}>{t('mgr.ho.moved', { type: tOptional(`mgr.type.${k}`) ?? k, n: String(n) })}</li>)}
              <li>{t('mgr.ho.views', { n: String(result.shared.views) })}</li>
              <li>{t('mgr.ho.reports', { n: String(result.shared.reports) })}</li>
              {result.pendingRequests > 0 ? <li>{t('mgr.ho.pending', { n: String(result.pendingRequests) })}</li> : null}
              {result.removedMemberships ? <li>{t('mgr.ho.removed')}</li> : null}
              {result.suspended ? <li>{t('mgr.ho.suspended')}</li> : null}
            </ul>
            <div><Button variant="secondary" onClick={reset}>{t('mgr.ho.again')}</Button></div>
          </>
        ) : null}
      </section>
      <History />
    </PageContainer>
  );
}

function History() {
  const list = useHandovers();
  if (!list.data) return null;
  return (
    <section aria-labelledby="ho-history" className="mt-6">
      <h2 id="ho-history" className="m-0 mb-2 text-base font-semibold">{t('mgr.ho.history')}</h2>
      {list.data.data.length === 0 ? <p className="m-0 text-sm text-fg-muted">{t('mgr.ho.historyEmpty')}</p> : (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm" data-testid="handover-history">
          {list.data.data.map((h) => <li key={h.id}>{t('mgr.ho.row', { user: h.user.displayName, by: h.by.displayName, when: dateTime(h.createdAt) })}</li>)}
        </ul>
      )}
    </section>
  );
}
