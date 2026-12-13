'use client';

import { Alert, Badge, Button, Checkbox, Dialog, DialogContent, DialogFooter, EmptyState, ErrorState, Field, Input, Select, Skeleton, Tabs, TabsList, TabsTrigger, useToast } from '@flexa/ui';
import { PhoneOutgoing, Plus } from 'lucide-react';
import { useState } from 'react';
import { useApp } from '../../../lib/app-context';
import { errorText } from '../../../lib/catalog';
import { useConfigLayer } from '../../../lib/config';
import { useDialerLists } from '../../../lib/dataservice';
import { useCampaignAction, useCampaigns, useCreateCampaign, useEntryAction, useMyCampaigns, useNextEntry, type AgentCampaign, type Campaign, type CampaignInput, type Entry } from '../../../lib/dialer-qa';
import { dateTime, formatNumber } from '../../../lib/format';
import { t } from '../../../lib/i18n';
import { useDirectorySearch } from '../../../lib/tasks';
import { PageContainer } from '../../_components/app-shell';
import { ListsPanel } from './lists';

// Dialer (CC-15, docs/p11-plan.md §24–25, §27): campaigns over dialer lists for those who run them (A34), the lists
// themselves, and the agent's own campaigns (preview: next contact, call or skip). The API checks do-not-call, consent
// and calling hours right before every call.

type Tab = 'campaigns' | 'lists' | 'mine';
const STATUS_TONE = { draft: 'neutral', running: 'success', paused: 'warning', finished: 'neutral' } as const;

export default function DialerPage() {
  const { can, nav } = useApp();
  const tabs: Tab[] = [
    ...(can('dialer.campaign.manage') ? (['campaigns'] as const) : []),
    ...(can('dialer.list.manage') ? (['lists'] as const) : []),
    ...(can('call_center.call.place') ? (['mine'] as const) : []),
  ];
  const [tab, setTab] = useState<Tab | null>(null);
  if (!nav) return null;
  const current = tab && tabs.includes(tab) ? tab : tabs[0];
  return (
    <PageContainer>
      <h1 className="m-0 font-display text-xl font-bold">{t('dc.title')}</h1>
      <p className="m-0 mb-4 mt-1 text-sm text-fg-muted">{t('dc.lead')}</p>
      {!current ? <EmptyState icon={PhoneOutgoing} title={t('dc.title')} description={t('error.FORBIDDEN')} /> : (
        <>
          {tabs.length > 1 ? (
            <Tabs value={current} onValueChange={(v) => { setTab(v as Tab); }}>
              <TabsList label={t('dc.title')} className="mb-4 overflow-x-auto">
                {tabs.map((x) => <TabsTrigger key={x} value={x} aria-controls="dialer-panel">{t(`dc.tab.${x}`)}</TabsTrigger>)}
              </TabsList>
            </Tabs>
          ) : null}
          <div id="dialer-panel" role="tabpanel" aria-label={t(`dc.tab.${current}`)}>
            {current === 'campaigns' ? <CampaignsPanel /> : current === 'lists' ? <ListsPanel /> : <MinePanel />}
          </div>
        </>
      )}
    </PageContainer>
  );
}

// ------------------------------------------------------------------ campaigns (managers)
function CampaignsPanel() {
  const list = useCampaigns();
  const [creating, setCreating] = useState(false);
  return (
    <section aria-labelledby="dc-campaigns">
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <h2 id="dc-campaigns" className="m-0 flex-1 text-base font-semibold">{t('dc.tab.campaigns')}</h2>
        <Button icon={<Plus aria-hidden size={16} />} onClick={() => { setCreating(true); }} data-testid="dc-new">{t('dc.new')}</Button>
      </div>
      {list.isError ? <ErrorState title={errorText(list.error)} retryLabel={t('common.retry')} onRetry={() => { void list.refetch(); }} />
        : !list.data ? <Skeleton className="h-40 w-full" />
          : list.data.data.length === 0 ? <EmptyState icon={PhoneOutgoing} title={t('dc.empty')} description={t('dc.emptyBody')} />
            : <ul className="m-0 flex list-none flex-col gap-2 p-0" data-testid="dc-list">{list.data.data.map((c) => <CampaignCard key={c.id} c={c} />)}</ul>}
      {creating ? <CreateDialog onClose={() => { setCreating(false); }} /> : null}
    </section>
  );
}

function CampaignCard({ c }: { c: Campaign }) {
  const act = useCampaignAction();
  const { toast } = useToast();
  const run = (action: 'start' | 'pause' | 'finish') => { act.mutateAsync({ id: c.id, action }).catch((e: unknown) => { toast({ kind: 'error', title: errorText(e) }); }); };
  const s = c.stats;
  return (
    <li className="flex flex-col gap-2 rounded-card border border-line bg-surface p-4 text-sm" data-testid="dc-item">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-semibold">{c.name}</span>
        <Badge tone={STATUS_TONE[c.status]} data-testid="dc-status">{t(`dc.status.${c.status}`)}</Badge>
        <Badge tone="neutral">{t(`dc.mode.${c.mode}`)}</Badge>
        <Badge tone={c.segment}>{c.segment.toUpperCase()}</Badge>
      </div>
      <p className="m-0 text-fg-muted">{c.list.name} · {c.agents.map((a) => a.displayName).join(', ')}</p>
      <p className="m-0 tabular-nums" data-testid="dc-progress">{t('dc.progress', { done: String(s.done), pending: String(s.pending), failed: String(s.failed), total: String(s.total) })}</p>
      <p className="m-0 text-xs text-fg-muted">{t('dc.skipped', { dnc: String(s.skipped.dnc), noConsent: String(s.skipped.no_consent), agent: String(s.skipped.agent) })}</p>
      <p className="m-0 text-xs text-fg-muted">{t('dc.contactRate', { rate: s.contactRate === null ? '–' : formatNumber(s.contactRate / 100, { style: 'percent', maximumFractionDigits: 1 }), attempts: String(s.attempts) })}</p>
      {s.perAgent.length ? <p className="m-0 text-xs text-fg-muted">{s.perAgent.map((a) => t('dc.perAgent', { name: a.user.displayName, answered: String(a.answered), calls: String(a.calls) })).join(' · ')}</p> : null}
      <div className="flex flex-wrap gap-2">
        {c.status === 'draft' || c.status === 'paused' ? <Button size="sm" loading={act.isPending} onClick={() => { run('start'); }} data-testid="dc-start">{t(c.status === 'draft' ? 'dc.start' : 'dc.resume')}</Button> : null}
        {c.status === 'running' ? <Button size="sm" variant="secondary" loading={act.isPending} onClick={() => { run('pause'); }}>{t('dc.pause')}</Button> : null}
        {c.status !== 'finished' ? <Button size="sm" variant="secondary" loading={act.isPending} onClick={() => { run('finish'); }}>{t('dc.finish')}</Button> : null}
      </div>
    </li>
  );
}

function CreateDialog({ onClose }: { onClose: () => void }) {
  const lists = useDialerLists();
  const people = useDirectorySearch('');
  const create = useCreateCampaign();
  const { toast } = useToast();
  // Left untouched, attempts and retry minutes are the workspace's (dialer.retry_rules); shown from the setting.
  const rules = useConfigLayer('dialer.retry_rules', 'tenant').data?.effective as { maxAttempts: number; busyMinutes: number; noAnswerMinutes: number; failedMinutes: number } | undefined;
  const [v, setV] = useState<CampaignInput>({ name: '', listId: '', mode: 'preview', agentIds: [] });
  const [error, setError] = useState<string | null>(null);
  const retry = v.retry ?? { busy: rules?.busyMinutes ?? 15, noAnswer: rules?.noAnswerMinutes ?? 120, failed: rules?.failedMinutes ?? 30 };
  const attempts = v.maxAttempts ?? rules?.maxAttempts ?? 3;
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={t('dc.new')} closeLabel={t('common.close')}>
        <form method="post" className="flex flex-col gap-3" onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          create.mutateAsync(v).then(() => { toast({ kind: 'success', title: t('dc.created') }); onClose(); }, (err: unknown) => { setError(errorText(err)); });
        }}>
          {error ? <Alert kind="error">{error}</Alert> : null}
          <Field label={t('dc.name')}>
            <Input value={v.name} onChange={(e) => { setV({ ...v, name: e.target.value }); }} required maxLength={120} data-testid="dc-name" />
          </Field>
          <Field label={t('dc.list')}>
            <Select value={v.listId || undefined} onValueChange={(x) => { setV({ ...v, listId: x }); }} options={(lists.data?.data ?? []).map((l) => ({ value: l.id, label: l.name }))} aria-label={t('dc.list')} />
          </Field>
          <Field label={t('dc.mode')} hint={t(`dc.modeHint.${v.mode}`)}>
            <Select value={v.mode} onValueChange={(x) => { setV({ ...v, mode: x as CampaignInput['mode'] }); }}
              options={[{ value: 'preview', label: t('dc.mode.preview') }, { value: 'progressive', label: t('dc.mode.progressive') }]} aria-label={t('dc.mode')} />
          </Field>
          <fieldset className="m-0 flex max-h-48 flex-col gap-1 overflow-y-auto border-0 p-0">
            <legend className="mb-1 text-sm font-medium">{t('dc.agents')}</legend>
            <p className="m-0 text-xs text-fg-muted">{t('dc.agentsHint')}</p>
            {(people.data?.data ?? []).map((p) => (
              <label key={p.id} className="flex items-center gap-2 text-sm">
                <Checkbox checked={v.agentIds.includes(p.id)} onCheckedChange={(x) => { setV({ ...v, agentIds: x === true ? [...v.agentIds, p.id] : v.agentIds.filter((y) => y !== p.id) }); }} />
                {p.displayName}
              </label>
            ))}
          </fieldset>
          <Field label={t('dc.maxAttempts')}>
            <Input type="number" min={1} max={10} value={String(attempts)} onChange={(e) => { setV({ ...v, maxAttempts: Number(e.target.value) }); }} className="max-w-24" />
          </Field>
          <fieldset className="m-0 grid grid-cols-3 gap-2 border-0 p-0">
            <legend className="mb-1 text-sm font-medium">{t('dc.retry')}</legend>
            {(['busy', 'noAnswer', 'failed'] as const).map((k) => (
              <Field key={k} label={t(`dc.retry.${k}`)}>
                <Input type="number" min={1} max={10080} value={String(retry[k])} onChange={(e) => { setV({ ...v, retry: { ...retry, [k]: Number(e.target.value) } }); }} />
              </Field>
            ))}
          </fieldset>
          <DialogFooter>
            <Button type="submit" loading={create.isPending} disabled={!v.name.trim() || !v.listId || v.agentIds.length === 0} data-testid="dc-create">{t('dc.create')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ------------------------------------------------------------------ the agent's campaigns
function MinePanel() {
  const mine = useMyCampaigns();
  if (mine.isError) return <ErrorState title={errorText(mine.error)} retryLabel={t('common.retry')} onRetry={() => { void mine.refetch(); }} />;
  if (!mine.data) return <Skeleton className="h-32 w-full" />;
  if (mine.data.data.length === 0) return <EmptyState icon={PhoneOutgoing} title={t('dc.tab.mine')} description={t('dc.mine.empty')} />;
  return <ul className="m-0 flex list-none flex-col gap-3 p-0" data-testid="dc-mine">{mine.data.data.map((c) => <AgentCampaignCard key={c.id} c={c} />)}</ul>;
}

function AgentCampaignCard({ c }: { c: AgentCampaign }) {
  const next = useNextEntry();
  const [entry, setEntry] = useState<Entry | null | undefined>(undefined);
  const { toast } = useToast();
  return (
    <li className="flex flex-col gap-2 rounded-card border border-line bg-surface p-4 text-sm" data-testid="dc-mine-item">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex-1 font-semibold">{c.name}</span>
        <Badge tone={STATUS_TONE[c.status]}>{t(`dc.status.${c.status}`)}</Badge>
        <Badge tone="neutral">{t(`dc.mode.${c.mode}`)}</Badge>
      </div>
      <p className="m-0 text-fg-muted">{t('dc.mine.pending', { n: String(c.pending), mine: String(c.mine) })}</p>
      {c.mode === 'progressive' ? <p className="m-0 text-xs text-fg-muted">{t('dc.progressiveHint')}</p> : c.status === 'running' ? (
        <>
          <div>
            <Button size="sm" loading={next.isPending} data-testid="dc-next"
              onClick={() => { next.mutateAsync(c.id).then((r) => { setEntry(r.entry); }, (e: unknown) => { toast({ kind: 'error', title: errorText(e) }); }); }}>
              {t('dc.next')}
            </Button>
          </div>
          {entry === null ? <p className="m-0 text-fg-muted">{t('dc.noneDue')}</p> : entry ? <EntryCard e={entry} onDone={(x) => { setEntry(x); }} /> : null}
        </>
      ) : null}
    </li>
  );
}

function EntryCard({ e, onDone }: { e: Entry; onDone: (e: Entry | undefined) => void }) {
  const act = useEntryAction();
  const { toast } = useToast();
  const run = (action: 'dial' | 'skip') => {
    act.mutateAsync({ id: e.id, action }).then((x) => {
      if (action === 'skip') { toast({ kind: 'info', title: t('dc.skippedDone') }); onDone(undefined); } else onDone(x);
    }, (err: unknown) => { toast({ kind: 'error', title: errorText(err) }); onDone(undefined); });
  };
  return (
    <section aria-label={e.contact.name} className="flex flex-col gap-2 rounded-card border border-line p-3" data-testid="dc-entry">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex-1 font-semibold">{e.contact.name}</span>
        <span className="tabular-nums">{e.phone}</span>
        <Badge tone={e.segment}>{e.segment.toUpperCase()}</Badge>
      </div>
      <p className="m-0 text-xs text-fg-muted">
        {t('dc.attempts', { n: String(e.attempts + (e.status === 'calling' ? 0 : 1)) })} · {t('dc.openTasks', { n: String(e.openTasks) })}
        {e.reservedUntil ? ` · ${t('dc.reservedUntil', { when: dateTime(e.reservedUntil) })}` : ''}
      </p>
      {e.lastCalls.length ? (
        <div>
          <p className="m-0 text-xs font-medium">{t('dc.lastCalls')}</p>
          <ul className="m-0 list-none p-0 text-xs text-fg-muted">
            {e.lastCalls.map((k) => <li key={k.at}>{dateTime(k.at)} · {t(`dc.call.${k.direction}`)} · {t(k.answered ? 'dc.call.answered' : 'dc.call.missed')}{k.dispositionLabel ? ` · ${k.dispositionLabel}` : ''}</li>)}
          </ul>
        </div>
      ) : null}
      {e.status === 'calling' ? <p className="m-0 font-medium" role="status">{t('dc.calling')}</p> : (
        <div className="flex gap-2">
          <Button size="sm" loading={act.isPending} onClick={() => { run('dial'); }} data-testid="dc-dial">{t('dc.dial')}</Button>
          <Button size="sm" variant="secondary" loading={act.isPending} onClick={() => { run('skip'); }} data-testid="dc-skip">{t('dc.skip')}</Button>
        </div>
      )}
    </section>
  );
}
