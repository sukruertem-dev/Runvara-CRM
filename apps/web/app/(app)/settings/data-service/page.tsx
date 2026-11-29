'use client';

import { DS_FIELDS, type DsField } from '@flexa/contracts';
import { Alert, Badge, Button, Checkbox, Dialog, DialogContent, DialogFooter, EmptyState, ErrorState, Field, Input, Select, Skeleton, Switch, useToast } from '@flexa/ui';
import { KeyRound, Plug, Plus } from 'lucide-react';
import { useState } from 'react';
import { errorText } from '../../../../lib/catalog';
import { useConfigLayer, useWriteConfig, type ConfigLayer } from '../../../../lib/config';
import {
  useCreateDsClient, useDsAccessLog, useDsClients, useDsUsage, usePatchDsClient, useRevokeDsClient, useRotateDsKey, type DsClient, type DsClients,
} from '../../../../lib/dataservice';
import { dateTime } from '../../../../lib/format';
import { t, type MessageKey } from '../../../../lib/i18n';
import { useTelephonyConfig } from '../../../../lib/telephony';
import { PageContainer } from '../../../_components/app-shell';
import { SettingsGate, SettingsHeader } from '../_parts/settings-nav';

// Settings → Data Service (A36, docs/p10-plan.md §17–21): service clients of the PBX/IVR with their key (shown once),
// scopes, segments, fields, addresses, certificate and rate; the workspace field policy; usage and the access log.

const SCOPES = ['lookup', 'routing', 'ingest', 'dialer_export'] as const;
type Scope = (typeof SCOPES)[number];
const OUTCOMES = ['hit', 'miss', 'field_denied', 'accepted', 'rejected', 'timeout', 'error', 'exported'] as const;
const OUTCOME_TONE: Record<string, 'success' | 'neutral' | 'warning' | 'danger' | 'info'> = {
  hit: 'success', miss: 'neutral', field_denied: 'warning', accepted: 'success', rejected: 'danger', timeout: 'danger', error: 'danger', exported: 'info',
};
const fieldLabel = (f: string): string => t(`ds.field.${f}` as MessageKey);

export default function DataServicePage() {
  return (
    <PageContainer>
      <SettingsGate anyOf={['data_service.client.manage']} module="data_service"><Inner /></SettingsGate>
    </PageContainer>
  );
}

function Inner() {
  const clients = useDsClients();
  const [key, setKey] = useState<string | null>(null);
  const [editing, setEditing] = useState<DsClient | 'new' | null>(null);
  return (
    <>
      <SettingsHeader title={t('ds.title')} lead={t('ds.lead')} actions={
        <Button icon={<Plus aria-hidden size={16} />} onClick={() => { setEditing('new'); }} disabled={!clients.data} data-testid="ds-new">{t('ds.new')}</Button>
      } />
      {clients.isError ? <ErrorState title={errorText(clients.error)} retryLabel={t('common.retry')} onRetry={() => { void clients.refetch(); }} />
        : !clients.data ? <Skeleton className="h-48 w-full" /> : (
          <div className="flex flex-col gap-6">
            <Clients data={clients.data} onEdit={setEditing} onKey={setKey} />
            <Policy />
            <Usage />
            <AccessLog data={clients.data} />
          </div>
        )}
      {editing && clients.data ? (
        <ClientDialog client={editing === 'new' ? null : editing} allowed={clients.data.policy.allowed} onClose={() => { setEditing(null); }} onKey={setKey} />
      ) : null}
      {key ? <KeyDialog value={key} onClose={() => { setKey(null); }} /> : null}
    </>
  );
}

function Clients({ data, onEdit, onKey }: { data: DsClients; onEdit: (c: DsClient) => void; onKey: (k: string) => void }) {
  const rotate = useRotateDsKey();
  const revoke = useRevokeDsClient();
  const { toast } = useToast();
  const [confirm, setConfirm] = useState<DsClient | null>(null);
  if (data.data.length === 0) return <EmptyState icon={Plug} title={t('ds.empty')} description={t('ds.emptyBody')} />;
  return (
    <section aria-labelledby="ds-clients">
      <h2 id="ds-clients" className="m-0 mb-2 text-base font-semibold">{t('ds.clients')}</h2>
      <ul className="m-0 flex list-none flex-col gap-2 p-0" data-testid="ds-client-list">
        {data.data.map((c) => (
          <li key={c.id} className="rounded-card border border-line bg-surface p-4 text-sm" data-testid="ds-client">
            <div className="mb-1 flex flex-wrap items-center gap-2">
              <span className="flex-1 font-semibold">{c.name}</span>
              <span className="font-mono text-xs text-fg-muted">fxds_{c.prefix}_…</span>
              {c.revokedAt ? <Badge tone="danger">{t('ds.revoked')}</Badge> : <Badge tone="success">{t('ds.active')}</Badge>}
            </div>
            <div className="flex flex-wrap gap-1">
              {c.scopes.map((s) => <Badge key={s} tone="info">{t(`ds.scope.${s}`)}</Badge>)}
              {c.segments.map((s) => <Badge key={s} tone={s}>{s.toUpperCase()}</Badge>)}
            </div>
            <p className="m-0 mt-2 text-fg-muted" data-testid="ds-client-fields">{t('ds.effective')}: {c.effectiveFields.map(fieldLabel).join(', ')}</p>
            <p className="m-0 mt-1 text-xs text-fg-muted">
              {t('ds.rate', { n: String(c.rateLimitPerMinute) })}
              {c.ipAllowlist.length ? ` · ${c.ipAllowlist.join(', ')}` : ` · ${t('ds.anyAddress')}`}
              {c.certSha256 ? ` · ${t('ds.certPinned')}` : ''}
              {` · ${c.lastUsedAt ? t('ds.lastUsed', { when: dateTime(c.lastUsedAt) }) : t('ds.neverUsed')}`}
            </p>
            {c.revokedAt ? null : (
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" onClick={() => { onEdit(c); }} data-testid="ds-edit">{t('ds.edit')}</Button>
                <Button size="sm" variant="ghost" icon={<KeyRound aria-hidden size={14} />} loading={rotate.isPending}
                  onClick={() => { rotate.mutateAsync(c.id).then((r) => { onKey(r.key); }, (e: unknown) => { toast({ kind: 'error', title: errorText(e) }); }); }}>
                  {t('ds.rotate')}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => { setConfirm(c); }} data-testid="ds-revoke">{t('ds.revoke')}</Button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {confirm ? (
        <Dialog open onOpenChange={(o) => { if (!o) setConfirm(null); }}>
          <DialogContent title={t('ds.revokeTitle', { name: confirm.name })} closeLabel={t('common.close')}>
            <p className="m-0 text-sm">{t('ds.revokeBody')}</p>
            <DialogFooter>
              <Button variant="secondary" onClick={() => { setConfirm(null); }}>{t('common.cancel')}</Button>
              <Button variant="danger" loading={revoke.isPending} data-testid="ds-revoke-confirm"
                onClick={() => { revoke.mutateAsync(confirm.id).then(() => { setConfirm(null); }, (e: unknown) => { toast({ kind: 'error', title: errorText(e) }); }); }}>
                {t('ds.revoke')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </section>
  );
}

function ClientDialog({ client, allowed, onClose, onKey }: { client: DsClient | null; allowed: readonly DsField[]; onClose: () => void; onKey: (k: string) => void }) {
  const create = useCreateDsClient();
  const patch = usePatchDsClient();
  const providers = useTelephonyConfig();
  const [v, setV] = useState({
    name: client?.name ?? '', scopes: client?.scopes ?? (['lookup'] as Scope[]), segments: client?.segments ?? (['b2b'] as ('b2b' | 'b2c')[]),
    fields: client?.fields ?? allowed.filter((f) => ['displayName', 'segment', 'priority', 'ownerExtension', 'openCaseCount'].includes(f)),
    ips: client?.ipAllowlist.join(', ') ?? '', cert: client?.certSha256 ?? '', rate: String(client?.rateLimitPerMinute ?? 1200), providerId: client?.providerId ?? '',
  });
  const [error, setError] = useState<string | null>(null);
  const set = (p: Partial<typeof v>): void => { setV((x) => ({ ...x, ...p })); };
  const toggle = <T extends string>(list: readonly T[], item: T, on: boolean): T[] => (on ? [...new Set([...list, item])] : list.filter((x) => x !== item));
  const ingest = v.scopes.includes('ingest');
  const valid = v.name.trim() && v.scopes.length && v.segments.length && v.fields.length && Number(v.rate) >= 1 && (!ingest || v.providerId) && (!v.cert || /^[0-9a-fA-F:]{64,95}$/.test(v.cert.trim()));
  const pending = create.isPending || patch.isPending;
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={client ? t('ds.editTitle', { name: client.name }) : t('ds.new')} closeLabel={t('common.close')}>
        <form method="post" className="flex flex-col gap-3" data-testid="ds-dialog" onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          const body = {
            name: v.name.trim(), scopes: v.scopes, segments: v.segments, fields: v.fields, ipAllowlist: v.ips.split(',').map((x) => x.trim()).filter(Boolean),
            certSha256: v.cert.trim() ? v.cert.trim().replace(/:/g, '').toLowerCase() : null, rateLimitPerMinute: Number(v.rate), providerId: ingest ? v.providerId : null,
          };
          (client ? patch.mutateAsync({ id: client.id, body }).then(() => { onClose(); }) : create.mutateAsync(body).then((r) => { onClose(); onKey(r.key); }))
            .catch((x: unknown) => { setError(errorText(x)); });
        }}>
          {error ? <Alert kind="error">{error}</Alert> : null}
          <Field label={t('ds.name')}><Input value={v.name} maxLength={120} onChange={(e) => { set({ name: e.target.value }); }} required autoFocus data-testid="ds-name" /></Field>
          <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
            <legend className="mb-1 text-sm font-medium">{t('ds.scopes')}</legend>
            {SCOPES.map((s) => (
              <label key={s} className="flex items-center gap-2 text-sm">
                <Checkbox checked={v.scopes.includes(s)} onCheckedChange={(c) => { set({ scopes: toggle(v.scopes, s, c === true) }); }} aria-label={t(`ds.scope.${s}`)} data-testid={`ds-scope-${s}`} />
                <span>{t(`ds.scope.${s}`)}<span className="block text-xs text-fg-muted">{t(`ds.scopeHint.${s}`)}</span></span>
              </label>
            ))}
          </fieldset>
          {ingest ? (
            <Field label={t('ds.provider')}>
              <Select aria-label={t('ds.provider')} value={v.providerId} onValueChange={(id) => { set({ providerId: id }); }} placeholder={t('ds.pickProvider')}
                options={(providers.data?.providers ?? []).map((p) => ({ value: p.id, label: p.name }))} />
            </Field>
          ) : null}
          <fieldset className="m-0 flex flex-wrap gap-4 border-0 p-0">
            <legend className="mb-1 text-sm font-medium">{t('ds.segments')}</legend>
            {(['b2b', 'b2c'] as const).map((s) => (
              <label key={s} className="flex items-center gap-2 text-sm">
                <Checkbox checked={v.segments.includes(s)} onCheckedChange={(c) => { set({ segments: toggle(v.segments, s, c === true) }); }} aria-label={s.toUpperCase()} data-testid={`ds-seg-${s}`} />
                {s.toUpperCase()}
              </label>
            ))}
          </fieldset>
          <fieldset className="m-0 grid gap-1.5 border-0 p-0 sm:grid-cols-2">
            <legend className="mb-1 text-sm font-medium">{t('ds.fields')}</legend>
            {allowed.map((f) => (
              <label key={f} className="flex items-center gap-2 text-sm">
                <Checkbox checked={v.fields.includes(f)} onCheckedChange={(c) => { set({ fields: toggle(v.fields, f, c === true) }); }} aria-label={fieldLabel(f)} />
                {fieldLabel(f)}
              </label>
            ))}
          </fieldset>
          <p className="m-0 text-xs text-fg-muted">{t('ds.fieldsHint')}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('ds.ips')} hint={t('ds.ipsHint')}><Input value={v.ips} onChange={(e) => { set({ ips: e.target.value }); }} /></Field>
            <Field label={t('ds.rateLabel')}><Input type="number" min={1} max={100000} value={v.rate} onChange={(e) => { set({ rate: e.target.value }); }} required /></Field>
          </div>
          <Field label={t('ds.cert')} hint={t('ds.certHint')}><Input value={v.cert} maxLength={95} onChange={(e) => { set({ cert: e.target.value }); }} className="font-mono" /></Field>
          <DialogFooter><Button type="submit" loading={pending} disabled={!valid} data-testid="ds-save">{client ? t('common.save') : t('settings.create')}</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function KeyDialog({ value, onClose }: { value: string; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={t('ds.keyTitle')} closeLabel={t('common.close')}>
        <Alert kind="warning">{t('ds.keyOnce')}</Alert>
        <p className="m-0 mt-3 break-all rounded-card bg-subtle p-3 font-mono text-sm" data-testid="ds-key">{value}</p>
        <DialogFooter>
          <Button variant="secondary" onClick={() => { void navigator.clipboard.writeText(value); }}>{t('tel.copy')}</Button>
          <Button onClick={onClose} data-testid="ds-key-done">{t('tel.done')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The workspace field policy (DS-04): the widest set any client may receive. */
function Policy() {
  const layer = useConfigLayer('data_service.field_policy', 'tenant');
  if (!layer.data) return null;
  return (
    <section aria-labelledby="ds-policy">
      <h2 id="ds-policy" className="m-0 mb-1 text-base font-semibold">{t('ds.policy')}</h2>
      <p className="m-0 mb-2 text-sm text-fg-muted">{t('ds.policyLead')}</p>
      <PolicyForm key={layer.data.version} layer={layer.data} />
    </section>
  );
}

function PolicyForm({ layer }: { layer: ConfigLayer }) {
  const write = useWriteConfig();
  const { toast } = useToast();
  const [allowed, setAllowed] = useState<DsField[]>((layer.effective as { allowed?: DsField[] }).allowed ?? []);
  const [error, setError] = useState<string | null>(null);
  return (
    <form method="post" className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4" onSubmit={(e) => {
      e.preventDefault();
      setError(null);
      write.mutateAsync({ key: 'data_service.field_policy', scope: 'tenant', value: { allowed }, version: layer.version })
        .then(() => { toast({ kind: 'success', title: t('ds.policySaved') }); }, (x: unknown) => { setError(errorText(x)); });
    }}>
      {error ? <Alert kind="error">{error}</Alert> : null}
      <div className="grid gap-2 sm:grid-cols-2">
        {DS_FIELDS.map((f) => (
          <label key={f} className="flex items-center gap-2 text-sm">
            <Switch checked={allowed.includes(f)} onCheckedChange={(on) => { setAllowed(on ? DS_FIELDS.filter((x) => x === f || allowed.includes(x)) : allowed.filter((x) => x !== f)); }}
              aria-label={fieldLabel(f)} data-testid={`ds-policy-${f}`} />
            {fieldLabel(f)}
          </label>
        ))}
      </div>
      <div><Button type="submit" size="sm" loading={write.isPending} disabled={allowed.length === 0} data-testid="ds-policy-save">{t('common.save')}</Button></div>
    </form>
  );
}

function Usage() {
  const usage = useDsUsage();
  const rows = usage.data?.data ?? [];
  if (rows.length === 0) return null;
  return (
    <section aria-labelledby="ds-usage">
      <h2 id="ds-usage" className="m-0 mb-2 text-base font-semibold">{t('ds.usage')}</h2>
      <div className="overflow-x-auto rounded-card border border-line">
        <table className="w-full text-left text-sm" data-testid="ds-usage">
          <thead className="bg-subtle text-xs text-fg-muted">
            <tr>
              <th scope="col" className="px-3 py-2 font-medium">{t('ds.name')}</th>
              <th scope="col" className="px-3 py-2 font-medium">{t('ds.u.requests')}</th>
              <th scope="col" className="px-3 py-2 font-medium">{t('ds.u.hits')}</th>
              <th scope="col" className="px-3 py-2 font-medium">{t('ds.u.misses')}</th>
              <th scope="col" className="px-3 py-2 font-medium">{t('ds.u.denied')}</th>
              <th scope="col" className="px-3 py-2 font-medium">{t('ds.u.errors')}</th>
              <th scope="col" className="px-3 py-2 font-medium">{t('ds.u.p95')}</th>
              <th scope="col" className="px-3 py-2 font-medium">{t('ds.u.week')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((u) => (
              <tr key={u.clientId} className="border-t border-line">
                <td className="px-3 py-2">{u.name}</td>
                <td className="px-3 py-2 tabular-nums">{u.requests24h}</td>
                <td className="px-3 py-2 tabular-nums">{u.hits24h}</td>
                <td className="px-3 py-2 tabular-nums">{u.misses24h}</td>
                <td className="px-3 py-2 tabular-nums">{u.denied24h}</td>
                <td className="px-3 py-2 tabular-nums">{u.errors24h}</td>
                <td className="px-3 py-2 tabular-nums">{u.p95LatencyMs24h === null ? '–' : t('ds.ms', { n: String(u.p95LatencyMs24h) })}</td>
                <td className="px-3 py-2 tabular-nums">{u.requests7d}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function AccessLog({ data }: { data: DsClients }) {
  const [clientId, setClientId] = useState<string>('all');
  const [outcome, setOutcome] = useState<string>('all');
  const log = useDsAccessLog({ clientId: clientId === 'all' ? null : clientId, outcome: outcome === 'all' ? null : outcome });
  const rows = log.data?.pages.flatMap((p) => p.data) ?? [];
  return (
    <section aria-labelledby="ds-log">
      <h2 id="ds-log" className="m-0 mb-1 text-base font-semibold">{t('ds.log')}</h2>
      <p className="m-0 mb-2 text-sm text-fg-muted">{t('ds.logLead')}</p>
      <div className="mb-2 grid gap-2 sm:grid-cols-2">
        <Field label={t('ds.logClient')}>
          <Select aria-label={t('ds.logClient')} value={clientId} onValueChange={setClientId} options={[{ value: 'all', label: t('ds.all') }, ...data.data.map((c) => ({ value: c.id, label: c.name }))]} />
        </Field>
        <Field label={t('ds.logOutcome')}>
          <Select aria-label={t('ds.logOutcome')} value={outcome} onValueChange={setOutcome} options={[{ value: 'all', label: t('ds.all') }, ...OUTCOMES.map((o) => ({ value: o, label: t(`ds.outcome.${o}`) }))]} />
        </Field>
      </div>
      {log.isError ? <ErrorState title={errorText(log.error)} retryLabel={t('common.retry')} onRetry={() => { void log.refetch(); }} /> : rows.length === 0 ? (
        <p className="m-0 text-sm text-fg-muted">{log.isPending ? t('common.loading') : t('ds.logEmpty')}</p>
      ) : (
        <div className="overflow-x-auto rounded-card border border-line">
          <table className="w-full text-left text-sm" data-testid="ds-log">
            <thead className="bg-subtle text-xs text-fg-muted">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">{t('ds.logAt')}</th>
                <th scope="col" className="px-3 py-2 font-medium">{t('ds.logClient')}</th>
                <th scope="col" className="px-3 py-2 font-medium">{t('ds.logEndpoint')}</th>
                <th scope="col" className="px-3 py-2 font-medium">{t('ds.logOutcome')}</th>
                <th scope="col" className="px-3 py-2 font-medium">{t('ds.logLatency')}</th>
                <th scope="col" className="px-3 py-2 font-medium">{t('ds.logDenied')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t border-line" data-testid="ds-log-row">
                  <td className="whitespace-nowrap px-3 py-2">{dateTime(r.at)}</td>
                  <td className="px-3 py-2">{r.clientName}</td>
                  <td className="px-3 py-2">{t(`ds.endpoint.${r.endpoint}`)}</td>
                  <td className="px-3 py-2"><Badge tone={OUTCOME_TONE[r.outcome] ?? 'neutral'}>{t(`ds.outcome.${r.outcome}`)} · {r.status}</Badge>{r.cached ? <span className="ml-1 text-xs text-fg-muted">{t('ds.cached')}</span> : null}</td>
                  <td className="px-3 py-2 tabular-nums">{t('ds.ms', { n: String(r.latencyMs) })}</td>
                  <td className="px-3 py-2">{r.fieldsDenied.length ? r.fieldsDenied.join(', ') : '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {log.hasNextPage ? <div className="mt-2"><Button size="sm" variant="secondary" loading={log.isFetchingNextPage} onClick={() => { void log.fetchNextPage(); }}>{t('ds.more')}</Button></div> : null}
    </section>
  );
}
