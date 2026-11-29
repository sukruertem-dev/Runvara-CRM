'use client';

import { Alert, Badge, Button, Checkbox, Dialog, DialogContent, DialogFooter, EmptyState, ErrorState, Field, IconButton, Input, Select, Skeleton, useToast } from '@flexa/ui';
import { ListChecks, PhoneOutgoing, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useApp } from '../../../lib/app-context';
import { errorText, useTeams } from '../../../lib/catalog';
import { useCreateDialerList, useDeleteDialerList, useDialerLists, useDialerPreview, usePatchDialerList, type DialerList } from '../../../lib/dataservice';
import { t } from '../../../lib/i18n';
import { PageContainer } from '../../_components/app-shell';

// Dialer lists (DS-06, A34, docs/p10-plan.md §20, B137): who a PBX dialer may call. The export to the PBX goes through
// the Data Service (consent and the do-not-call list applied); campaigns and pacing come with the dialer (P11).

const RFM = ['champions', 'loyal', 'new', 'at_risk', 'hibernating', 'regular'] as const;
type Rfm = (typeof RFM)[number];

export default function DialerPage() {
  const { can, nav } = useApp();
  const lists = useDialerLists();
  const [editing, setEditing] = useState<DialerList | 'new' | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const allowed = can('dialer.list.manage');
  return (
    <PageContainer>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h1 className="m-0 flex-1 font-display text-xl font-bold">{t('dl.title')}</h1>
        {allowed ? <Button icon={<Plus aria-hidden size={16} />} onClick={() => { setEditing('new'); }} data-testid="dl-new">{t('dl.new')}</Button> : null}
      </div>
      <p className="m-0 mb-4 text-sm text-fg-muted">{t('dl.lead')}</p>
      {!allowed ? <EmptyState icon={PhoneOutgoing} title={t('dl.title')} description={t('error.FORBIDDEN')} />
        : lists.isError ? <ErrorState title={errorText(lists.error)} retryLabel={t('common.retry')} onRetry={() => { void lists.refetch(); }} />
          : !lists.data ? <Skeleton className="h-40 w-full" />
            : lists.data.data.length === 0 ? <EmptyState icon={ListChecks} title={t('dl.empty')} description={t('dl.emptyBody')} />
              : (
                <ul className="m-0 flex list-none flex-col gap-2 p-0" data-testid="dl-list">
                  {lists.data.data.map((l) => <ListRow key={l.id} list={l} onEdit={() => { setEditing(l); }} previewing={preview === l.id} onPreview={() => { setPreview(preview === l.id ? null : l.id); }} />)}
                </ul>
              )}
      {editing ? <ListDialog list={editing === 'new' ? null : editing} b2cOn={nav?.modules.some((m) => m.id === 'sales_b2c') ?? false} onClose={() => { setEditing(null); }} /> : null}
    </PageContainer>
  );
}

function ListRow({ list, onEdit, previewing, onPreview }: { list: DialerList; onEdit: () => void; previewing: boolean; onPreview: () => void }) {
  const remove = useDeleteDialerList();
  const { toast } = useToast();
  return (
    <li className="rounded-card border border-line bg-surface p-4 text-sm" data-testid="dl-item">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex-1 font-semibold">{list.name}</span>
        <Badge tone={list.segment}>{list.segment.toUpperCase()}</Badge>
        {list.team ? <Badge tone="neutral">{list.team.name}</Badge> : <Badge tone="neutral">{t('dl.wholeSegment')}</Badge>}
        <IconButton size="sm" label={t('dl.delete', { name: list.name })} onClick={() => { remove.mutateAsync(list.id).catch((e: unknown) => { toast({ kind: 'error', title: errorText(e) }); }); }}>
          <Trash2 aria-hidden size={14} />
        </IconButton>
      </div>
      {list.tags.length || list.rfm.length ? (
        <p className="m-0 mt-1 text-fg-muted">{[...list.tags.map((x) => `#${x}`), ...list.rfm.map((r) => t(`dl.rfm.${r}`))].join(' · ')}</p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" onClick={onEdit} data-testid="dl-edit">{t('ds.edit')}</Button>
        <Button size="sm" variant="ghost" onClick={onPreview} data-testid="dl-preview">{previewing ? t('dl.hidePreview') : t('dl.preview')}</Button>
      </div>
      {previewing ? <Preview id={list.id} /> : null}
    </li>
  );
}

function Preview({ id }: { id: string }) {
  const p = useDialerPreview(id);
  if (p.isError) return <Alert kind="error" className="mt-2">{errorText(p.error)}</Alert>;
  if (!p.data) return <Skeleton className="mt-2 h-16 w-full" />;
  return (
    <div className="mt-3 rounded-card bg-subtle p-3" data-testid="dl-preview-box">
      <p className="m-0 font-medium" data-testid="dl-callable">{t('dl.callable', { n: String(p.data.callable) })}</p>
      <p className="m-0 mt-1 text-xs text-fg-muted">{t('dl.excluded', { phone: String(p.data.excluded.noPhone), dnc: String(p.data.excluded.dnc), consent: String(p.data.excluded.noConsent) })}</p>
      {p.data.sample.length ? (
        <ul className="m-0 mt-2 list-none p-0 text-sm">
          {p.data.sample.map((s) => <li key={s.contactId}>{s.name} <span className="font-mono text-fg-muted">{s.phone}</span></li>)}
        </ul>
      ) : null}
    </div>
  );
}

function ListDialog({ list, b2cOn, onClose }: { list: DialerList | null; b2cOn: boolean; onClose: () => void }) {
  const create = useCreateDialerList();
  const patch = usePatchDialerList();
  const teams = useTeams();
  const [v, setV] = useState({ name: list?.name ?? '', segment: list?.segment ?? (b2cOn ? 'b2c' : 'b2b'), tags: list?.tags.join(', ') ?? '', rfm: list?.rfm ?? ([] as Rfm[]), teamId: list?.team?.id ?? 'none' });
  const [error, setError] = useState<string | null>(null);
  const set = (p: Partial<typeof v>): void => { setV((x) => ({ ...x, ...p })); };
  const b2c = v.segment === 'b2c';
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={list ? t('dl.editTitle', { name: list.name }) : t('dl.new')} closeLabel={t('common.close')}>
        <form method="post" className="flex flex-col gap-3" data-testid="dl-dialog" onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          const tags = b2c ? v.tags.split(',').map((x) => x.trim()).filter(Boolean) : [];
          const rfm = b2c ? v.rfm : [];
          const teamId = v.teamId === 'none' ? null : v.teamId;
          (list
            ? patch.mutateAsync({ id: list.id, version: list.version, body: { name: v.name.trim(), tags, rfm, teamId } })
            : create.mutateAsync({ name: v.name.trim(), segment: v.segment, tags, rfm, teamId }))
            .then(() => { onClose(); }, (x: unknown) => { setError(errorText(x)); });
        }}>
          {error ? <Alert kind="error">{error}</Alert> : null}
          <Field label={t('dl.name')}><Input value={v.name} maxLength={200} onChange={(e) => { set({ name: e.target.value }); }} required autoFocus data-testid="dl-name" /></Field>
          {list ? null : (
            <Field label={t('dl.segment')}>
              <Select aria-label={t('dl.segment')} value={v.segment} onValueChange={(s) => { set({ segment: s === 'b2c' ? 'b2c' : 'b2b' }); }}
                options={[{ value: 'b2b', label: 'B2B' }, ...(b2cOn ? [{ value: 'b2c', label: 'B2C' }] : [])]} />
            </Field>
          )}
          {b2c ? (
            <>
              <Field label={t('dl.tags')} hint={t('dl.tagsHint')}><Input value={v.tags} onChange={(e) => { set({ tags: e.target.value }); }} data-testid="dl-tags" /></Field>
              <fieldset className="m-0 grid gap-1.5 border-0 p-0 sm:grid-cols-3">
                <legend className="mb-1 text-sm font-medium">{t('dl.rfmLabel')}</legend>
                {RFM.map((r) => (
                  <label key={r} className="flex items-center gap-2 text-sm">
                    <Checkbox checked={v.rfm.includes(r)} onCheckedChange={(c) => { set({ rfm: c === true ? [...new Set([...v.rfm, r])] : v.rfm.filter((x) => x !== r) }); }} aria-label={t(`dl.rfm.${r}`)} />
                    {t(`dl.rfm.${r}`)}
                  </label>
                ))}
              </fieldset>
            </>
          ) : null}
          <Field label={t('dl.team')} hint={t('dl.teamHint')}>
            <Select aria-label={t('dl.team')} value={v.teamId} onValueChange={(id) => { set({ teamId: id }); }}
              options={[{ value: 'none', label: t('dl.wholeSegment') }, ...(teams.data?.data ?? []).map((x) => ({ value: x.id, label: x.name }))]} />
          </Field>
          <DialogFooter><Button type="submit" loading={create.isPending || patch.isPending} disabled={!v.name.trim()} data-testid="dl-save">{list ? t('common.save') : t('settings.create')}</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
