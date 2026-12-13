'use client';

import { Alert, Badge, Button, Combobox, Dialog, DialogContent, DialogFooter, ErrorState, Field, IconButton, Input, Select, Skeleton, useToast } from '@flexa/ui';
import { Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { errorText } from '../../../../lib/catalog';
import { dateTime } from '../../../../lib/format';
import { t } from '../../../../lib/i18n';
import { useDirectorySearch } from '../../../../lib/tasks';
import { useAddNumber, useCreateProvider, useDnc, useDncWrite, useRemoveExtension, useRemoveNumber, useRotateSecret, useSetExtension, useTelephonyConfig, useTestProvider, type TelephonyConfig } from '../../../../lib/telephony';
import { PageContainer } from '../../../_components/app-shell';
import { SettingsGate, SettingsHeader } from '../_parts/settings-nav';
import { CallingHoursSection, OutcomesSection } from './calling-settings';
import { ConnectionSection, PoliciesSection, ServiceLevelSection } from './call-center-settings';

// Settings → Telephony (CC-03, A33, docs/p10-plan.md §1–2, §22): providers (webhook CCaaS or Asterisk ARI), DIDs,
// extensions, calling hours, do-not-call list, call outcomes.

export default function TelephonyPage() {
  return (
    <PageContainer>
      <SettingsGate anyOf={['call_center.telephony.configure']} module="call_center"><Inner /></SettingsGate>
    </PageContainer>
  );
}

function Inner() {
  const cfg = useTelephonyConfig();
  const [secret, setSecret] = useState<string | null>(null);
  return (
    <>
      <SettingsHeader title={t('settings.telephony')} lead={t('tel.lead')} actions={<NewProvider onSecret={setSecret} />} />
      {cfg.isError ? <ErrorState title={errorText(cfg.error)} retryLabel={t('common.retry')} onRetry={() => { void cfg.refetch(); }} />
        : !cfg.data ? <Skeleton className="h-48 w-full" /> : (
          <div className="flex flex-col gap-6">
            <Providers cfg={cfg.data} onSecret={setSecret} />
            {cfg.data.providers.length ? <Numbers cfg={cfg.data} /> : null}
            {cfg.data.providers.length ? <Extensions cfg={cfg.data} /> : null}
            <CallingHoursSection />
            <Dnc />
            <OutcomesSection />
            {cfg.data.providers.length ? <ConnectionSection cfg={cfg.data} /> : null}
            <PoliciesSection />
            <ServiceLevelSection />
          </div>
        )}
      {secret ? <SecretDialog secret={secret} onClose={() => { setSecret(null); }} /> : null}
    </>
  );
}

const webhookUrl = (path: string): string => (typeof window === 'undefined' ? path : `${window.location.origin}/api${path}`);

function Providers({ cfg, onSecret }: { cfg: TelephonyConfig; onSecret: (s: string) => void }) {
  const test = useTestProvider();
  const rotate = useRotateSecret();
  const { toast } = useToast();
  if (cfg.providers.length === 0) return <p className="m-0 text-sm text-fg-muted">{t('tel.noProviders')}</p>;
  return (
    <section aria-labelledby="tp-title">
      <h2 id="tp-title" className="m-0 mb-2 text-base font-semibold">{t('tel.providers')}</h2>
      <ul className="m-0 flex list-none flex-col gap-2 p-0" data-testid="provider-list">
        {cfg.providers.map((p) => (
          <li key={p.id} className="rounded-card border border-line bg-surface p-4 text-sm">
            <div className="mb-1 flex flex-wrap items-center gap-2">
              <span className="flex-1 font-semibold">{p.name}</span>
              <Badge tone="info" data-testid="provider-kind">{t(p.kind === 'asterisk_ari' ? 'tel.kind.asterisk_ari' : 'tel.kind.webhook_ccaas')}</Badge>
              <Badge tone={p.status === 'active' ? 'success' : 'neutral'}>{t(`tel.status.${p.status}`)}</Badge>
              {p.lastTest ? <Badge tone={p.lastTest.ok ? 'success' : 'danger'} data-testid="provider-test-result">{p.lastTest.ok ? t('tel.testOk') : t('tel.testFailed')}</Badge> : null}
            </div>
            <p className="m-0 text-fg-muted">{p.baseUrl} · {p.accountId}{p.ipAllowlist.length ? ` · ${p.ipAllowlist.join(', ')}` : ''}</p>
            {p.kind === 'asterisk_ari'
              ? <p className="m-0 mt-1 font-mono text-xs" data-testid="provider-ari">{t('tel.ariSummary', { app: p.options.appName ?? '', trunk: p.options.trunkPrefix ?? '', context: p.options.outboundContext ?? '' })}</p>
              : <p className="m-0 mt-1 break-all font-mono text-xs" data-testid="provider-webhook">{webhookUrl(p.webhookPath)}</p>}
            <p className="m-0 mt-1 text-xs text-fg-muted">{p.lastEventAt ? t('tel.lastEvent', { when: dateTime(p.lastEventAt) }) : t('tel.noEvents')}{p.lastTest?.error ? ` · ${p.lastTest.error}` : ''}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" loading={test.isPending} data-testid="provider-test"
                onClick={() => { test.mutateAsync(p.id).then((r) => { toast({ kind: r.ok ? 'success' : 'error', title: r.ok ? t('tel.testOk') : (r.error ?? t('tel.testFailed')) }); }, (e: unknown) => { toast({ kind: 'error', title: errorText(e) }); }); }}>
                {t('tel.test')}
              </Button>
              <Button size="sm" variant="ghost" loading={rotate.isPending}
                onClick={() => { rotate.mutateAsync(p.id).then((r) => { onSecret(r.webhookSecret); }, (e: unknown) => { toast({ kind: 'error', title: errorText(e) }); }); }}>
                {t('tel.rotate')}
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function NewProvider({ onSecret }: { onSecret: (s: string) => void }) {
  const create = useCreateProvider();
  const [open, setOpen] = useState(false);
  const [v, setV] = useState({ kind: 'webhook_ccaas' as 'webhook_ccaas' | 'asterisk_ari', name: '', baseUrl: 'https://', accountId: '', apiToken: '', ips: '', appName: 'flexa', trunkPrefix: 'PJSIP/trunk', outboundContext: 'from-flexa' });
  const [error, setError] = useState<string | null>(null);
  const set = (p: Partial<typeof v>): void => { setV((x) => ({ ...x, ...p })); };
  const ari = v.kind === 'asterisk_ari';
  const valid = v.name.trim() && /^https?:\/\/.+/.test(v.baseUrl) && v.accountId.trim() && v.apiToken && (!ari || (v.appName.trim() && v.trunkPrefix.trim() && v.outboundContext.trim()));
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button icon={<Plus aria-hidden size={16} />} onClick={() => { setOpen(true); setError(null); }} data-testid="provider-new">{t('tel.newProvider')}</Button>
      <DialogContent title={t('tel.newProvider')} closeLabel={t('common.close')}>
        <form method="post" className="flex flex-col gap-3" data-testid="provider-dialog" onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          const common = { name: v.name.trim(), baseUrl: v.baseUrl.trim(), accountId: v.accountId.trim(), apiToken: v.apiToken, ipAllowlist: v.ips.split(',').map((x) => x.trim()).filter(Boolean) };
          create.mutateAsync(ari
            ? { kind: 'asterisk_ari', ...common, options: { appName: v.appName.trim(), trunkPrefix: v.trunkPrefix.trim(), outboundContext: v.outboundContext.trim(), agentTech: 'PJSIP' } }
            : { kind: 'webhook_ccaas', ...common })
            // An ARI provider receives no webhooks: its secret only signs events sent through the Data Service.
            .then((r) => { setOpen(false); if (!ari) onSecret(r.webhookSecret); }, (x: unknown) => { setError(errorText(x)); });
        }}>
          {error ? <Alert kind="error">{error}</Alert> : null}
          <Field label={t('tel.kind')}>
            <div data-testid="provider-kind-select">
              <Select aria-label={t('tel.kind')} value={v.kind} onValueChange={(k) => { set({ kind: k === 'asterisk_ari' ? 'asterisk_ari' : 'webhook_ccaas', baseUrl: k === 'asterisk_ari' ? 'http://' : 'https://' }); }}
                options={[{ value: 'webhook_ccaas', label: t('tel.kind.webhook_ccaas') }, { value: 'asterisk_ari', label: t('tel.kind.asterisk_ari') }]} />
            </div>
          </Field>
          <p className="m-0 text-sm text-fg-muted">{ari ? t('tel.ariHint') : t('tel.kindHint')}</p>
          <Field label={t('tel.name')}><Input value={v.name} maxLength={120} onChange={(e) => { set({ name: e.target.value }); }} required autoFocus /></Field>
          <Field label={ari ? t('tel.ariBaseUrl') : t('tel.baseUrl')}><Input type="url" value={v.baseUrl} maxLength={500} onChange={(e) => { set({ baseUrl: e.target.value }); }} required /></Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={ari ? t('tel.ariUser') : t('tel.accountId')}><Input value={v.accountId} maxLength={200} onChange={(e) => { set({ accountId: e.target.value }); }} required /></Field>
            <Field label={ari ? t('tel.ariPassword') : t('tel.apiToken')}><Input type="password" autoComplete="off" value={v.apiToken} maxLength={500} onChange={(e) => { set({ apiToken: e.target.value }); }} required /></Field>
          </div>
          {ari ? (
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label={t('tel.ariApp')}><Input value={v.appName} maxLength={40} onChange={(e) => { set({ appName: e.target.value }); }} required /></Field>
              <Field label={t('tel.ariTrunk')} hint={t('tel.ariTrunkHint')}><Input value={v.trunkPrefix} maxLength={80} onChange={(e) => { set({ trunkPrefix: e.target.value }); }} required /></Field>
              <Field label={t('tel.ariContext')} hint={t('tel.ariContextHint')}><Input value={v.outboundContext} maxLength={80} onChange={(e) => { set({ outboundContext: e.target.value }); }} required /></Field>
            </div>
          ) : <Field label={t('tel.ips')} hint={t('tel.ipsHint')}><Input value={v.ips} onChange={(e) => { set({ ips: e.target.value }); }} /></Field>}
          <DialogFooter><Button type="submit" loading={create.isPending} disabled={!valid} data-testid="provider-save">{t('settings.create')}</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SecretDialog({ secret, onClose }: { secret: string; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={t('tel.secretTitle')} closeLabel={t('common.close')}>
        <Alert kind="warning">{t('tel.secretOnce')}</Alert>
        <p className="m-0 mt-3 break-all rounded-card bg-subtle p-3 font-mono text-sm" data-testid="provider-secret">{secret}</p>
        <DialogFooter>
          <Button variant="secondary" onClick={() => { void navigator.clipboard.writeText(secret); }}>{t('tel.copy')}</Button>
          <Button onClick={onClose}>{t('tel.done')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Numbers({ cfg }: { cfg: TelephonyConfig }) {
  const add = useAddNumber();
  const remove = useRemoveNumber();
  const { toast } = useToast();
  const [provider, setProvider] = useState(cfg.providers[0]?.id ?? '');
  const [number, setNumber] = useState('');
  const [label, setLabel] = useState('');
  return (
    <section aria-labelledby="tn-title">
      <h2 id="tn-title" className="m-0 mb-2 text-base font-semibold">{t('tel.numbers')}</h2>
      <ul className="m-0 mb-3 flex list-none flex-col gap-1.5 p-0 text-sm" data-testid="number-list">
        {cfg.numbers.map((n) => (
          <li key={n.id} className="flex items-center gap-2">
            <span className="font-mono">{n.e164}</span><span className="flex-1 text-fg-muted">{n.label}</span>
            <IconButton size="sm" label={t('tel.removeNumber', { number: n.e164 })} onClick={() => { remove.mutate(n.id); }}><Trash2 aria-hidden size={14} /></IconButton>
          </li>
        ))}
        {cfg.numbers.length === 0 ? <li className="text-fg-muted">{t('tel.noNumbers')}</li> : null}
      </ul>
      <form method="post" className="grid items-end gap-2 sm:grid-cols-4" onSubmit={(e) => {
        e.preventDefault();
        add.mutateAsync({ providerId: provider, number: number.trim(), label: label.trim() }).then(() => { setNumber(''); setLabel(''); }, (x: unknown) => { toast({ kind: 'error', title: errorText(x) }); });
      }}>
        <Field label={t('tel.provider')}><Select aria-label={t('tel.provider')} value={provider} onValueChange={setProvider} options={cfg.providers.map((p) => ({ value: p.id, label: p.name }))} /></Field>
        <Field label={t('tel.number')}><Input type="tel" value={number} onChange={(e) => { setNumber(e.target.value); }} data-testid="number-input" /></Field>
        <Field label={t('tel.label')}><Input value={label} maxLength={120} onChange={(e) => { setLabel(e.target.value); }} /></Field>
        <Button type="submit" size="sm" disabled={!number.trim() || !provider} loading={add.isPending} data-testid="number-add">{t('tel.addNumber')}</Button>
      </form>
    </section>
  );
}

function Extensions({ cfg }: { cfg: TelephonyConfig }) {
  const set = useSetExtension();
  const remove = useRemoveExtension();
  const { toast } = useToast();
  const [term, setTerm] = useState('');
  const people = useDirectorySearch(term);
  const [provider, setProvider] = useState(cfg.providers[0]?.id ?? '');
  const [extension, setExtension] = useState('');
  const [user, setUser] = useState<string | null>(null);
  return (
    <section aria-labelledby="te-title">
      <h2 id="te-title" className="m-0 mb-2 text-base font-semibold">{t('tel.extensions')}</h2>
      <ul className="m-0 mb-3 flex list-none flex-col gap-1.5 p-0 text-sm" data-testid="extension-list">
        {cfg.extensions.map((x) => (
          <li key={`${x.providerId}${x.extension}`} className="flex items-center gap-2">
            <span className="w-16 font-mono">{x.extension}</span><span className="flex-1">{x.user.displayName}</span>
            <IconButton size="sm" label={t('tel.removeExtension', { extension: x.extension })} onClick={() => { remove.mutate({ providerId: x.providerId, extension: x.extension }); }}><Trash2 aria-hidden size={14} /></IconButton>
          </li>
        ))}
        {cfg.extensions.length === 0 ? <li className="text-fg-muted">{t('tel.noExtensions')}</li> : null}
      </ul>
      <form method="post" className="grid items-end gap-2 sm:grid-cols-4" onSubmit={(e) => {
        e.preventDefault();
        if (!user) return;
        set.mutateAsync({ providerId: provider, extension: extension.trim(), userId: user }).then(() => { setExtension(''); setUser(null); }, (x: unknown) => { toast({ kind: 'error', title: errorText(x) }); });
      }}>
        <Field label={t('tel.provider')}><Select aria-label={t('tel.provider')} value={provider} onValueChange={setProvider} options={cfg.providers.map((p) => ({ value: p.id, label: p.name }))} /></Field>
        <Field label={t('tel.extension')}><Input value={extension} maxLength={40} onChange={(e) => { setExtension(e.target.value); }} data-testid="extension-input" /></Field>
        <Field label={t('tel.user')}>
          <Combobox aria-label={t('tel.user')} value={user} onValueChange={setUser} onSearch={setTerm} options={(people.data?.data ?? []).map((p) => ({ value: p.id, label: p.displayName }))}
            placeholder={t('tel.pickUser')} searchPlaceholder={t('tel.pickUser')} emptyText={t('common.noResults')} />
        </Field>
        <Button type="submit" size="sm" disabled={!extension.trim() || !user || !provider} loading={set.isPending} data-testid="extension-add">{t('tel.addExtension')}</Button>
      </form>
    </section>
  );
}

function Dnc() {
  const list = useDnc();
  const { add, remove } = useDncWrite();
  const { toast } = useToast();
  const [number, setNumber] = useState('');
  const [reason, setReason] = useState('');
  return (
    <section aria-labelledby="td-title">
      <h2 id="td-title" className="m-0 mb-1 text-base font-semibold">{t('tel.dnc')}</h2>
      <p className="m-0 mb-2 text-sm text-fg-muted">{t('tel.dncLead')}</p>
      <ul className="m-0 mb-3 flex list-none flex-col gap-1.5 p-0 text-sm" data-testid="dnc-list">
        {(list.data?.data ?? []).map((d) => (
          <li key={d.e164} className="flex items-center gap-2">
            <span className="font-mono">{d.e164}</span><span className="flex-1 text-fg-muted">{d.reason}</span>
            <IconButton size="sm" label={t('tel.removeDnc', { number: d.e164 })} onClick={() => { remove.mutate(d.e164); }}><Trash2 aria-hidden size={14} /></IconButton>
          </li>
        ))}
      </ul>
      <form method="post" className="grid items-end gap-2 sm:grid-cols-3" onSubmit={(e) => {
        e.preventDefault();
        add.mutateAsync({ number: number.trim(), reason: reason.trim() }).then(() => { setNumber(''); setReason(''); }, (x: unknown) => { toast({ kind: 'error', title: errorText(x) }); });
      }}>
        <Field label={t('tel.number')}><Input type="tel" value={number} onChange={(e) => { setNumber(e.target.value); }} data-testid="dnc-input" /></Field>
        <Field label={t('tel.dncReason')}><Input value={reason} maxLength={300} onChange={(e) => { setReason(e.target.value); }} /></Field>
        <Button type="submit" size="sm" disabled={!number.trim()} loading={add.isPending} data-testid="dnc-add">{t('tel.addDnc')}</Button>
      </form>
    </section>
  );
}
