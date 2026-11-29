'use client';

import { Alert, Badge, Button, Field, IconButton, Input, Select, useToast } from '@flexa/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Phone, X } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { request } from '../../lib/api';
import { useApp } from '../../lib/app-context';
import { errorText } from '../../lib/catalog';
import { t } from '../../lib/i18n';
import { useRealtimeEvent } from '../../lib/realtime';
import { useLinkCall, useScreenPop, type Pop } from '../../lib/telephony';

// The incoming call (CC-04/05, docs/p10-plan.md §4): the stream says only which call; the caller is then asked with the
// agent's own rights. Unknown (or not readable): no record details, a quick contact instead.

export function CallPanel() {
  const [callId, setCallId] = useState<string | null>(null);
  const qc = useQueryClient();
  useRealtimeEvent((e) => {
    if (!e.type.startsWith('call.') || !e.callId) return;
    const id = e.callId;
    if (e.type === 'call.ringing') setCallId(id);
    // A queue call may reach its agent only on answer (no extension while ringing): open it then, unless a call is shown.
    else if (e.type === 'call.answered') setCallId((cur) => cur ?? id);
    void qc.invalidateQueries({ queryKey: ['calls', 'pop', e.callId] });
  });
  const pop = useScreenPop(callId);
  if (!callId || !pop.data) return null;
  return <Panel pop={pop.data} onClose={() => { setCallId(null); }} />;
}

function Panel({ pop, onClose }: { pop: Pop; onClose: () => void }) {
  const c = pop.call;
  const link = useLinkCall(c.id);
  const { toast } = useToast();
  const number = c.direction === 'in' ? c.from : c.to;
  const chosen = c.related;
  return (
    <aside role="dialog" aria-modal="false" aria-labelledby="call-panel-title" data-testid="call-panel"
      className="fixed bottom-4 right-4 z-50 w-[22rem] max-w-[calc(100vw-2rem)] rounded-card border border-line bg-surface p-4 shadow-lg">
      <div className="mb-2 flex items-start gap-2">
        <Phone aria-hidden size={18} className="mt-0.5 text-accent" />
        <div className="min-w-0 flex-1">
          <h2 id="call-panel-title" className="m-0 text-sm font-semibold">{t(c.direction === 'in' ? 'call.incoming' : 'call.outgoing')}</h2>
          <p className="m-0 font-mono text-sm" data-testid="call-number">{number}</p>
        </div>
        <Badge tone={c.status === 'ended' ? 'neutral' : c.status === 'ringing' ? 'warning' : 'success'} data-testid="call-status">{t(`call.status.${c.status}`)}</Badge>
        <IconButton size="sm" label={t('common.close')} onClick={onClose}><X aria-hidden size={14} /></IconButton>
      </div>
      {pop.known ? (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-sm" data-testid="call-matches">
          {pop.matches.map((m) => (
            <li key={`${m.type}${m.id}`} className="flex flex-wrap items-center gap-2">
              <Link href={`/crm/${m.type}/${m.id}`} className="min-w-0 flex-1 truncate font-medium">{m.name}{m.accountName ? ` · ${m.accountName}` : ''}</Link>
              {m.segments.map((s) => <Badge key={s} tone={s}>{t(`shell.segment.${s}`)}</Badge>)}
              {pop.matches.length > 1 && !(chosen?.type === m.type && chosen.id === m.id) ? (
                <Button size="sm" variant="ghost" loading={link.isPending} onClick={() => { link.mutateAsync({ type: m.type, id: m.id }).then(() => { toast({ kind: 'success', title: t('call.linked') }); }, (e: unknown) => { toast({ kind: 'error', title: errorText(e) }); }); }}>
                  {t('call.link')}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : <Unknown pop={pop} />}
    </aside>
  );
}

/** An unknown (or not readable) caller: nothing about any record, a quick contact with the number. */
function Unknown({ pop }: { pop: Pop }) {
  const { nav } = useApp();
  const segments = nav?.segments ?? [];
  const link = useLinkCall(pop.call.id);
  const qc = useQueryClient();
  const [first, setFirst] = useState('');
  const [last, setLast] = useState('');
  const [segment, setSegment] = useState<string>(segments[0] ?? 'b2c');
  const [error, setError] = useState<string | null>(null);
  const number = pop.call.direction === 'in' ? pop.call.from : pop.call.to;
  const create = useMutation({
    mutationFn: async () => {
      const c = await request<{ id: string }>('/v1/contacts', {
        method: 'POST', idempotencyKey: crypto.randomUUID(),
        body: { firstName: first.trim(), lastName: last.trim(), segments: [segment], contactPoints: [{ kind: 'phone', value: number, isPrimary: true }] },
      });
      await link.mutateAsync({ type: 'contact', id: c.id });
      return c;
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['calls', 'pop', pop.call.id] }); },
    onError: (e) => { setError(errorText(e)); },
  });
  return (
    <div data-testid="call-unknown">
      <p className="m-0 mb-2 text-sm text-fg-muted">{t('call.unknown')}</p>
      <form method="post" className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); setError(null); create.mutate(); }}>
        {error ? <Alert kind="error">{error}</Alert> : null}
        <div className="grid grid-cols-2 gap-2">
          <Field label={t('customer.firstName')}><Input value={first} maxLength={120} onChange={(e) => { setFirst(e.target.value); }} required /></Field>
          <Field label={t('customer.lastName')}><Input value={last} maxLength={120} onChange={(e) => { setLast(e.target.value); }} /></Field>
        </div>
        {segments.length > 1 ? (
          <Field label={t('call.segment')}>
            <Select aria-label={t('call.segment')} value={segment} onValueChange={setSegment} options={segments.map((s) => ({ value: s, label: t(`shell.segment.${s}`) }))} />
          </Field>
        ) : null}
        <Button type="submit" size="sm" loading={create.isPending} disabled={!first.trim()} data-testid="call-quick-create">{t('call.quickCreate')}</Button>
      </form>
    </div>
  );
}
