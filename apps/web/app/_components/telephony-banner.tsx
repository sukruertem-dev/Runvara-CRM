'use client';

import { Alert, Button, Dialog, DialogContent, DialogFooter, Field, Input, Select, Textarea, useToast } from '@flexa/ui';
import { useState } from 'react';
import { useApp } from '../../lib/app-context';
import { errorText } from '../../lib/catalog';
import { noteDoc, useDispositions, useManualCall, useTelephonyStatus } from '../../lib/call-center';
import { t } from '../../lib/i18n';

// The PBX is unreachable (ADR-0015 §6, docs/p10-plan.md §14): agents are told and log their calls by hand; when the
// connection is back the reconciliation joins those entries to the PBX's records.

const localNow = (): string => {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
};

export function TelephonyBanner() {
  const { can } = useApp();
  const allowed = can('call_center.call.receive') || can('call_center.call.place');
  const status = useTelephonyStatus(allowed);
  const [open, setOpen] = useState(false);
  if (!allowed || !status.data?.manualMode) return null;
  return (
    <div className="border-b border-line px-3 py-2 md:px-4" data-testid="telephony-banner">
      <Alert kind="warning">
        <span className="flex flex-wrap items-center gap-3">
          <span className="flex-1">{t('cc.manual.banner')}</span>
          {can('call_center.disposition.set') ? <Button size="sm" variant="secondary" onClick={() => { setOpen(true); }} data-testid="manual-call-open">{t('cc.manual.log')}</Button> : null}
        </span>
      </Alert>
      {open ? <ManualCallDialog onClose={() => { setOpen(false); }} /> : null}
    </div>
  );
}

function ManualCallDialog({ onClose }: { onClose: () => void }) {
  const save = useManualCall();
  const codes = (useDispositions().data?.codes ?? []).filter((c) => c.followUp !== 'callback');
  const { toast } = useToast();
  const [direction, setDirection] = useState<'in' | 'out'>('in');
  const [number, setNumber] = useState('');
  const [when, setWhen] = useState(localNow);
  const [minutes, setMinutes] = useState('1');
  const [codeValue, setCode] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const chosen = codes.find((c) => c.code === codeValue);
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={t('cc.manual.title')} description={t('cc.manual.lead')} closeLabel={t('common.close')}>
        <form method="post" className="flex flex-col gap-3" onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          save.mutateAsync({
            direction, number, startedAt: new Date(when).toISOString(), durationSec: Math.round(Number(minutes) * 60), dispositionCode: codeValue, note: noteDoc(note),
          }).then(() => { toast({ kind: 'success', title: t('cc.manual.saved') }); onClose(); }, (err: unknown) => { setError(errorText(err)); });
        }}>
          {error ? <Alert kind="error">{error}</Alert> : null}
          <div className="grid grid-cols-2 gap-2">
            <Field label={t('cc.manual.direction')}>
              <Select aria-label={t('cc.manual.direction')} value={direction} onValueChange={(v) => { setDirection(v as 'in' | 'out'); }}
                options={[{ value: 'in', label: t('call.incoming') }, { value: 'out', label: t('call.outgoing') }]} />
            </Field>
            <Field label={t('cc.manual.number')}><Input value={number} maxLength={40} onChange={(e) => { setNumber(e.target.value); }} required inputMode="tel" /></Field>
            <Field label={t('cc.manual.when')}><Input type="datetime-local" value={when} max={localNow()} onChange={(e) => { setWhen(e.target.value); }} required /></Field>
            <Field label={t('cc.manual.minutes')}><Input type="number" min={0} max={1440} step="0.5" value={minutes} onChange={(e) => { setMinutes(e.target.value); }} required /></Field>
          </div>
          <Field label={t('cc.disposition')}>
            <Select aria-label={t('cc.disposition')} value={codeValue} onValueChange={setCode} placeholder={t('cc.pickDisposition')} options={codes.map((c) => ({ value: c.code, label: c.label }))} />
          </Field>
          <Field label={chosen?.requiresNote ? t('cc.noteRequired') : t('cc.note')}>
            <Textarea value={note} rows={3} maxLength={5000} onChange={(e) => { setNote(e.target.value); }} required={chosen?.requiresNote === true} />
          </Field>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
            <Button type="submit" loading={save.isPending} disabled={!chosen || !number.trim()}>{t('cc.manual.save')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
