'use client';

import { Alert, Badge, Button, Checkbox, Dialog, DialogContent, DialogFooter, EmptyState, ErrorState, IconButton, Input, RoleBadge, SegmentBadge, Select, Skeleton, useToast } from '@flexa/ui';
import { Pencil, UserRound } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { useApp } from '../../../../lib/app-context';
import { errorText, useTeams } from '../../../../lib/catalog';
import { formatDate } from '../../../../lib/format';
import { roleLabel, t } from '../../../../lib/i18n';
import { useMembers, useSetAccess, type Member, type RoleKey } from '../../../../lib/members';
import { PageContainer } from '../../../_components/app-shell';
import { SettingsGate, SettingsHeader } from '../_parts/settings-nav';

// Settings → Members: who holds which role and segment (A04, A05). An Admin changes both; a Manager the segments
// they hold themselves, for the members of their teams. The API decides; the screen only offers what it accepts.

const ROLES: readonly RoleKey[] = ['admin', 'manager', 'sales_rep', 'call_agent', 'analyst'];
const SEGMENTS = ['b2b', 'b2c'] as const;
type Segment = (typeof SEGMENTS)[number];
type Filter = 'all' | Segment;

const segmentLabel = (s: Segment) => t(`shell.segment.${s}`);
const holds = (m: Member, s: Segment) => m.segments.some((g) => g.segment === s);
const withEnd = (name: string, until: string | null | undefined) => (until ? t('mem.until', { name, date: formatDate(until) }) : name);
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

export default function MembersPage() {
  return (
    <PageContainer>
      <SettingsGate anyOf={['users.manage', 'authz.segments.grant']}>
        <Members />
      </SettingsGate>
    </PageContainer>
  );
}

function Members() {
  const { me, nav, can } = useApp();
  const wanted = useSearchParams().get('without');
  const list = useMembers();
  const teams = useTeams();
  const [term, setTerm] = useState('');
  const [without, setWithout] = useState<Filter>(wanted === 'b2b' || wanted === 'b2c' ? wanted : 'all');
  const [editing, setEditing] = useState<Member | null>(null);
  const header = <SettingsHeader title={t('mem.title')} lead={t('mem.lead')} />;
  if (list.isError) return <>{header}<ErrorState title={t('common.loadError')} retryLabel={t('common.retry')} onRetry={() => { void list.refetch(); }} /></>;
  if (!list.data || !nav) return <>{header}<Skeleton className="h-64 w-full" /></>;

  const admin = can('users.manage');
  const sold = SEGMENTS.filter((s) => nav.salesMode === 'both' || nav.salesMode === `${s}_only`);
  const q = term.trim().toLocaleLowerCase('tr');
  const all = list.data.data;
  const shown = all.filter((m) => (without === 'all' || !holds(m, without)) && (!q || m.displayName.toLocaleLowerCase('tr').includes(q) || m.email.toLowerCase().includes(q)));
  const teamName = new Map((teams.data?.data ?? []).map((x) => [x.id, x.name]));
  return (
    <>
      {header}
      <div className="mb-4 flex flex-wrap gap-2">
        <Input type="search" className="w-full sm:w-72" aria-label={t('mem.search')} placeholder={t('mem.search')} value={term} onChange={(e) => { setTerm(e.target.value); }} data-testid="member-search" />
        <Select
          className="w-full sm:w-64"
          aria-label={t('mem.filter')}
          value={without}
          onValueChange={(v) => { setWithout(v as Filter); }}
          options={[{ value: 'all', label: t('mem.filter.all') }, ...SEGMENTS.filter((s) => sold.includes(s) || s === without).map((s) => ({ value: s, label: t('mem.filter.without', { segment: segmentLabel(s) }) }))]}
        />
      </div>
      {shown.length === 0 ? (
        <EmptyState icon={UserRound} title={t('mem.empty')} description={t(all.length === 0 ? 'mem.noneBody' : 'mem.emptyBody')} />
      ) : (
        <ul className="m-0 list-none divide-y divide-line rounded-card border border-line bg-surface p-0" data-testid="members">
          {shown.map((m) => (
            <MemberRow
              key={m.userId}
              member={m}
              self={m.userId === me.user.id}
              teams={m.teams.flatMap((x) => teamName.get(x.teamId) ?? []).join(', ')}
              // A Manager's only change here is segments, and never their own.
              editable={m.status === 'active' && (admin || m.userId !== me.user.id)}
              onEdit={() => { setEditing(m); }}
            />
          ))}
        </ul>
      )}
      {editing ? <AccessDialog member={editing} self={editing.userId === me.user.id} admin={admin} sold={sold} own={nav.segments} onClose={() => { setEditing(null); }} /> : null}
    </>
  );
}

function MemberRow({ member: m, self, teams, editable, onEdit }: { member: Member; self: boolean; teams: string; editable: boolean; onEdit: () => void }) {
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3" data-testid={`member-${m.email}`}>
      <div className="min-w-0 flex-1 basis-56">
        <p className="m-0 flex flex-wrap items-center gap-2 text-sm font-semibold">
          <span className="min-w-0 truncate">{m.displayName}</span>
          {self ? <Badge tone="info">{t('mem.you')}</Badge> : null}
          {m.status !== 'active' ? <Badge tone="warning">{t('mem.suspended')}</Badge> : null}
        </p>
        <p className="m-0 truncate text-xs text-fg-muted">{m.email}</p>
        <p className="m-0 truncate text-xs text-fg-muted">{teams || t('mem.noTeam')}</p>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {m.roles.map((r) => <RoleBadge key={r} role={r} label={withEnd(roleLabel(r), m.temporaryRoles.find((x) => x.role === r)?.validUntil)} />)}
        {m.segments.map((g) => <SegmentBadge key={g.segment} segment={g.segment} label={withEnd(segmentLabel(g.segment), g.validUntil)} />)}
        {m.segments.length === 0 ? <Badge tone="neutral">{t('mem.noSegment')}</Badge> : null}
      </div>
      {editable ? <IconButton size="sm" label={t('mem.edit', { name: m.displayName })} onClick={onEdit}><Pencil aria-hidden size={14} /></IconButton> : <span aria-hidden className="size-7" />}
    </li>
  );
}

function AccessDialog({ member, self, admin, sold, own, onClose }: { member: Member; self: boolean; admin: boolean; sold: readonly Segment[]; own: readonly Segment[]; onClose: () => void }) {
  const save = useSetAccess();
  const { toast } = useToast();
  const held = member.segments.map((g) => g.segment);
  const [roles, setRoles] = useState<readonly RoleKey[]>(ROLES.filter((r) => member.roles.includes(r)));
  const [segments, setSegments] = useState<readonly Segment[]>(held);
  const [error, setError] = useState<string | null>(null);
  const mayGrant = (s: Segment) => admin || own.includes(s);
  const editRoles = admin && !self;
  const rolesChanged = editRoles && !sameSet(roles, member.roles);
  const segmentsChanged = !sameSet(segments, held);

  function submit(): void {
    setError(null);
    save.mutateAsync({
      userId: member.userId,
      roles: rolesChanged ? roles : null,
      // A grant that ends by itself keeps its end; segments this person may not grant are left out (and untouched).
      segments: segmentsChanged ? segments.filter(mayGrant).map((segment) => ({ segment, validUntil: member.segments.find((g) => g.segment === segment)?.validUntil ?? null })) : null,
    }).then(
      () => { toast({ kind: 'success', title: t('mem.saved', { name: member.displayName }) }); onClose(); },
      (e: unknown) => { setError(errorText(e)); },
    );
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={t('mem.editTitle', { name: member.displayName })} closeLabel={t('common.close')}>
        <form method="post" onSubmit={(e) => { e.preventDefault(); submit(); }} className="flex flex-col gap-4" data-testid="access-dialog">
          {error ? <Alert kind="error">{error}</Alert> : null}
          {admin ? (
            <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
              <legend className="mb-1 p-0 text-sm font-medium">{t('mem.roles')}</legend>
              {ROLES.map((r) => (
                <label key={r} className="flex items-center gap-2 text-sm">
                  <Checkbox checked={roles.includes(r)} disabled={!editRoles} onCheckedChange={(on) => { setRoles(on === true ? [...roles, r] : roles.filter((x) => x !== r)); }} aria-label={roleLabel(r)} />
                  {withEnd(roleLabel(r), member.temporaryRoles.find((x) => x.role === r)?.validUntil)}
                </label>
              ))}
              <p className="m-0 text-xs text-fg-muted" role={roles.length === 0 ? 'status' : undefined}>{t(self ? 'mem.rolesSelf' : roles.length === 0 ? 'mem.rolesNone' : 'mem.rolesHint')}</p>
            </fieldset>
          ) : null}
          <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
            <legend className="mb-1 p-0 text-sm font-medium">{t('mem.segments')}</legend>
            {SEGMENTS.filter((s) => sold.includes(s) || held.includes(s)).map((s) => (
              <label key={s} className="flex flex-wrap items-center gap-2 text-sm">
                <Checkbox checked={segments.includes(s)} disabled={!mayGrant(s)} onCheckedChange={(on) => { setSegments(on === true ? [...segments, s] : segments.filter((x) => x !== s)); }} aria-label={segmentLabel(s)} />
                {withEnd(segmentLabel(s), member.segments.find((g) => g.segment === s)?.validUntil)}
                {mayGrant(s) ? null : <span className="text-xs text-fg-muted">{t('mem.segmentForeign')}</span>}
              </label>
            ))}
            <p className="m-0 text-xs text-fg-muted" role="status">{t(segments.length === 0 ? 'mem.segmentsNone' : 'mem.segmentsHint')}</p>
          </fieldset>
          <DialogFooter>
            <Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
            <Button type="submit" loading={save.isPending} disabled={(!rolesChanged && !segmentsChanged) || (editRoles && roles.length === 0)} data-testid="access-save">{t('common.save')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
