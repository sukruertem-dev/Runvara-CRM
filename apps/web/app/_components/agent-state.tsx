'use client';

import { Badge, Button, Dialog, DialogContent, DialogFooter, Field, Select, useToast } from '@flexa/ui';
import { Headset } from 'lucide-react';
import { useState } from 'react';
import { useApp } from '../../lib/app-context';
import { errorText } from '../../lib/catalog';
import { useAgentState, useDispositions, useSetAgentState } from '../../lib/call-center';
import { t } from '../../lib/i18n';

// The agent's own state (CC-10, docs/p10-plan.md §9) in the top bar: ready, on a break with a reason, offline. During a
// call and its wrap-up the state follows the call; a PBX that did not take the change is said so.

const TONE = { ready: 'success', on_call: 'warning', wrap_up: 'info', break: 'neutral', offline: 'neutral' } as const;

export function AgentStateMenu() {
  const { can } = useApp();
  const allowed = can('call_center.agent_state.set');
  const state = useAgentState(allowed);
  const [open, setOpen] = useState(false);
  if (!allowed || !state.data) return null;
  const s = state.data;
  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => { setOpen(true); }} data-testid="agent-state" aria-label={t('cc.state.label', { state: t(`cc.state.${s.state}`) })}>
        <Headset aria-hidden size={15} />
        <Badge tone={TONE[s.state]}>{s.state === 'break' && s.reason ? `${t('cc.state.break')} · ${s.reason}` : t(`cc.state.${s.state}`)}</Badge>
      </Button>
      {open ? <StateDialog current={s.state} onClose={() => { setOpen(false); }} /> : null}
    </>
  );
}

function StateDialog({ current, onClose }: { current: string; onClose: () => void }) {
  const set = useSetAgentState();
  const reasons = useDispositions().data?.breakReasons ?? [];
  const { toast } = useToast();
  const [state, setState] = useState<'ready' | 'break' | 'offline'>(current === 'ready' ? 'break' : 'ready');
  const [reason, setReason] = useState('');
  const busy = current === 'on_call';
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={t('cc.state.title')} closeLabel={t('common.close')}>
        <form method="post" className="flex flex-col gap-3" onSubmit={(e) => {
          e.preventDefault();
          set.mutateAsync({ state, reason: state === 'break' ? reason : null }).then((r) => {
            toast(r.syncError ? { kind: 'error', title: t('cc.state.syncFailed') } : { kind: 'success', title: t('cc.state.saved') });
            onClose();
          }, (err: unknown) => { toast({ kind: 'error', title: errorText(err) }); });
        }}>
          {busy ? <p className="m-0 text-sm text-fg-muted">{t('cc.state.busy')}</p> : null}
          <Field label={t('cc.state.label', { state: '' }).trim()}>
            <Select aria-label={t('cc.state.title')} value={state} onValueChange={(v) => { setState(v as 'ready' | 'break' | 'offline'); }} disabled={busy}
              options={(['ready', 'break', 'offline'] as const).map((v) => ({ value: v, label: t(`cc.state.${v}`) }))} />
          </Field>
          {state === 'break' ? (
            <Field label={t('cc.state.reason')}>
              <Select aria-label={t('cc.state.reason')} value={reason} onValueChange={setReason} placeholder={t('cc.state.pickReason')} options={reasons.map((r) => ({ value: r, label: r }))} />
            </Field>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
            <Button type="submit" loading={set.isPending} disabled={busy || (state === 'break' && !reason)} data-testid="agent-state-save">{t('common.save')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
