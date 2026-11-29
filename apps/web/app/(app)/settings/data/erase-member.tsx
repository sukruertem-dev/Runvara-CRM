'use client';

import { Alert, Button, Combobox, Dialog, DialogContent, DialogFooter, Field, useToast } from '@flexa/ui';
import { UserX } from 'lucide-react';
import { useState } from 'react';
import { request } from '../../../../lib/api';
import { useApp } from '../../../../lib/app-context';
import { errorText } from '../../../../lib/catalog';
import { t } from '../../../../lib/i18n';
import { useDirectorySearch } from '../../../../lib/tasks';

// Erase a member (P11a, docs/p11-plan.md §5, AC-F7-5): what they own goes to another member, their links in the
// workspace go, their sessions end; with no other workspace their personal data is anonymized. Cannot be undone.

export function EraseMember() {
  const { me, can } = useApp();
  const { toast } = useToast();
  const [term, setTerm] = useState('');
  const [toTerm, setToTerm] = useState('');
  const people = useDirectorySearch(term);
  const owners = useDirectorySearch(toTerm);
  const [user, setUser] = useState<string | null>(null);
  const [to, setTo] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!can('users.manage')) return null;
  const name = (id: string | null) => [...(people.data?.data ?? []), ...(owners.data?.data ?? [])].find((p) => p.id === id)?.displayName ?? '';
  const others = (list: { id: string; displayName: string }[] | undefined, except: string | null) =>
    (list ?? []).filter((p) => p.id !== me.user.id && p.id !== except).map((p) => ({ value: p.id, label: p.displayName }));
  return (
    <section className="mb-6 rounded-card border border-danger bg-surface p-4" aria-labelledby="erase-h" data-testid="erase-member">
      <h2 id="erase-h" className="m-0 mb-1 text-base font-semibold">{t('erase.title')}</h2>
      <p className="m-0 mb-3 text-sm text-fg-muted">{t('erase.body')}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t('erase.member')}>
          <div data-testid="erase-user">
            <Combobox aria-label={t('erase.member')} value={user} onValueChange={(v) => { setUser(v); setError(null); }} onSearch={setTerm} options={others(people.data?.data, null)}
              placeholder={t('erase.pick')} searchPlaceholder={t('erase.pick')} emptyText={t('common.noResults')} />
          </div>
        </Field>
        <Field label={t('erase.to')} hint={t('erase.toHint')}>
          <div data-testid="erase-to">
            <Combobox aria-label={t('erase.to')} value={to} onValueChange={(v) => { setTo(v); setError(null); }} onSearch={setToTerm} options={[{ value: me.user.id, label: me.user.displayName }, ...others(owners.data?.data, user)]}
              placeholder={t('erase.pick')} searchPlaceholder={t('erase.pick')} emptyText={t('common.noResults')} />
          </div>
        </Field>
      </div>
      <Button className="mt-3" variant="danger" icon={<UserX aria-hidden size={16} />} disabled={!user || !to} onClick={() => { setOpen(true); }} data-testid="erase-open">{t('erase.action')}</Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent title={t('erase.confirmTitle', { name: name(user) })} closeLabel={t('common.close')}>
          {error ? <Alert kind="error">{error}</Alert> : null}
          <p className="m-0 text-sm">{t('erase.confirmBody', { to: name(to) })}</p>
          <DialogFooter>
            <Button variant="secondary" onClick={() => { setOpen(false); }}>{t('common.cancel')}</Button>
            <Button variant="danger" loading={busy} data-testid="erase-confirm" onClick={() => {
              if (!user || !to) return;
              setBusy(true);
              request<{ anonymized: boolean; transferred: Record<string, number> }>(`/v1/users/${user}/erase`, { method: 'POST', body: { transferTo: to } }).then((r) => {
                setOpen(false);
                setUser(null);
                const moved = Object.values(r.transferred).reduce((a, b) => a + b, 0);
                toast({ kind: 'success', title: r.anonymized ? t('erase.doneAnonymized', { n: moved }) : t('erase.doneKept', { n: moved }) });
              }, (x: unknown) => { setError(errorText(x)); }).finally(() => { setBusy(false); });
            }}>{t('erase.confirm')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
