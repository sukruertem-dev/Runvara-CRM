'use client';

import { Alert, Button, Combobox, Dialog, DialogContent, DialogFooter, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Field, IconButton, Input, Select, Switch, Textarea, useToast } from '@flexa/ui';
import { Download, X } from 'lucide-react';
import { useState } from 'react';
import { errorText } from '../../../../lib/catalog';
import { dateTime } from '../../../../lib/format';
import { t } from '../../../../lib/i18n';
import { exportReport, useCreateSaved, useDeleteSaved, useDeliveries, useSchedule, useUnschedule, useUpdateSaved, type Definition, type ExportSource, type Saved, type ScheduleInput } from '../../../../lib/reports';
import { useDirectorySearch } from '../../../../lib/tasks';

// Actions on a report (P11b): export under the policy, save, schedule by e-mail, delete.

export function ExportMenu({ source }: { source: ExportSource }) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const go = (format: 'csv' | 'xlsx') => {
    setBusy(true);
    exportReport(source, format).then(() => { toast({ kind: 'success', title: t('report.exported'), description: t('report.exportHint') }); }, (err: unknown) => { toast({ kind: 'error', title: errorText(err) }); })
      .finally(() => { setBusy(false); });
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="secondary" disabled={busy} data-testid="report-export"><Download aria-hidden size={16} />{t('report.export')}</Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => { go('csv'); }} data-testid="report-export-csv">{t('report.exportCsv')}</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => { go('xlsx'); }}>{t('report.exportXlsx')}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Save a new report, or change the name and sharing of an existing one. */
export function SaveDialog({ definition, existing, onClose, onSaved }: {
  definition: Definition;
  existing?: Saved | undefined;
  onClose: () => void;
  onSaved: (s: Saved) => void;
}) {
  const { toast } = useToast();
  const create = useCreateSaved();
  const update = useUpdateSaved();
  const [name, setName] = useState(existing?.name ?? '');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [visibility, setVisibility] = useState<'private' | 'shared'>(existing?.visibility ?? 'private');
  const [error, setError] = useState<string | null>(null);
  const pending = create.isPending || update.isPending;
  const save = () => {
    setError(null);
    const done = (s: Saved) => { toast({ kind: 'success', title: t(existing ? 'report.updatedToast' : 'report.savedToast') }); onSaved(s); };
    if (existing) update.mutateAsync({ id: existing.id, version: existing.version, body: { name: name.trim(), description, visibility, definition } }).then(done, (e: unknown) => { setError(errorText(e)); });
    else create.mutateAsync({ name: name.trim(), description, visibility, definition }).then(done, (e: unknown) => { setError(errorText(e)); });
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={t('report.saveTitle')} closeLabel={t('common.close')}>
        <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); save(); }}>
          {error ? <Alert kind="error">{error}</Alert> : null}
          <Field label={t('report.name')}><Input value={name} onChange={(e) => { setName(e.target.value); }} maxLength={120} required data-testid="report-save-name" /></Field>
          <Field label={t('report.description')}><Textarea value={description} onChange={(e) => { setDescription(e.target.value); }} maxLength={1000} rows={2} /></Field>
          <Field label={t('report.visibility')}>
            <Select value={visibility} onValueChange={(v) => { setVisibility(v as 'private' | 'shared'); }} options={[{ value: 'private', label: t('report.visibility.private') }, { value: 'shared', label: t('report.visibility.shared') }]} />
          </Field>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
            <Button type="submit" disabled={pending || !name.trim()} data-testid="report-save-submit">{t('report.save')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const HOURS = Array.from({ length: 24 }, (_, h) => ({ value: String(h), label: `${String(h).padStart(2, '0')}:00` }));
const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7].map((d) => ({ value: String(d), label: t(`report.weekday.${String(d) as '1'}`) }));
const DAYS = Array.from({ length: 28 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }));

export function ScheduleDialog({ report, onClose }: { report: Saved; onClose: () => void }) {
  const { toast } = useToast();
  const put = useSchedule();
  const remove = useUnschedule();
  const s = report.schedule;
  const [frequency, setFrequency] = useState<ScheduleInput['frequency']>(s?.frequency ?? 'weekly');
  const [hour, setHour] = useState(s?.hour ?? 8);
  const [weekday, setWeekday] = useState(s?.weekday ?? 1);
  const [dayOfMonth, setDay] = useState(s?.dayOfMonth ?? 1);
  const [format, setFormat] = useState<'summary' | 'csv'>(s?.format ?? 'summary');
  const [active, setActive] = useState(s?.active ?? true);
  const [recipients, setRecipients] = useState<{ id: string; displayName: string }[]>(s?.recipients ?? []);
  const [term, setTerm] = useState('');
  const people = useDirectorySearch(term);
  const [error, setError] = useState<string | null>(null);
  const deliveries = useDeliveries(report.id, true);
  const save = () => {
    setError(null);
    put.mutateAsync({
      id: report.id,
      body: { frequency, hour, ...(frequency === 'weekly' ? { weekday } : {}), ...(frequency === 'monthly' ? { dayOfMonth } : {}), format, active, recipients: recipients.map((r) => r.id) },
    }).then(() => { toast({ kind: 'success', title: t('report.scheduleSaved') }); onClose(); }, (e: unknown) => { setError(errorText(e)); });
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={t('report.scheduleTitle')} description={t('report.scheduleLead')} closeLabel={t('common.close')} wide>
        <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); save(); }}>
          {error ? <Alert kind="error">{error}</Alert> : null}
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label={t('report.frequency')}>
              <Select value={frequency} onValueChange={(v) => { setFrequency(v as ScheduleInput['frequency']); }} options={(['daily', 'weekly', 'monthly'] as const).map((f) => ({ value: f, label: t(`report.frequency.${f}`) }))} />
            </Field>
            {frequency === 'weekly' ? <Field label={t('report.weekday')}><Select value={String(weekday)} onValueChange={(v) => { setWeekday(Number(v)); }} options={WEEKDAYS} /></Field> : null}
            {frequency === 'monthly' ? <Field label={t('report.dayOfMonth')}><Select value={String(dayOfMonth)} onValueChange={(v) => { setDay(Number(v)); }} options={DAYS} /></Field> : null}
            <Field label={t('report.hour')}><Select value={String(hour)} onValueChange={(v) => { setHour(Number(v)); }} options={HOURS} /></Field>
          </div>
          <Field label={t('report.recipients')} hint={t('report.recipientsHint')}>
            <Combobox
              value={null}
              onValueChange={(v) => {
                const p = people.data?.data.find((x) => x.id === v);
                if (p && !recipients.some((r) => r.id === p.id) && recipients.length < 20) setRecipients([...recipients, p]);
              }}
              options={(people.data?.data ?? []).filter((p) => !recipients.some((r) => r.id === p.id)).map((p) => ({ value: p.id, label: p.displayName }))}
              placeholder={t('report.addRecipient')}
              searchPlaceholder={t('erase.pick')}
              emptyText={t('search.noneBody')}
              onSearch={setTerm}
            />
          </Field>
          <ul className="m-0 flex list-none flex-wrap gap-2 p-0" data-testid="report-recipients">
            {recipients.map((r) => (
              <li key={r.id} className="inline-flex items-center gap-1 rounded-full border border-line px-2 py-0.5 text-sm">
                {r.displayName}
                <IconButton size="sm" label={t('report.removeRecipient', { name: r.displayName })} onClick={() => { setRecipients(recipients.filter((x) => x.id !== r.id)); }}><X aria-hidden size={12} /></IconButton>
              </li>
            ))}
          </ul>
          <Field label={t('report.format')}>
            <Select value={format} onValueChange={(v) => { setFormat(v as 'summary' | 'csv'); }} options={[{ value: 'summary', label: t('report.format.summary') }, { value: 'csv', label: t('report.format.csv') }]} />
          </Field>
          <label className="flex items-center gap-2 text-sm"><Switch checked={active} onCheckedChange={setActive} />{t('report.active')}</label>
          {s ? <p className="m-0 text-xs text-fg-muted">{t('report.next', { time: dateTime(s.nextRunAt) })}</p> : null}
          {s ? (
            <div>
              <h3 className="m-0 mb-1 text-sm font-semibold">{t('report.deliveries')}</h3>
              {(deliveries.data?.data ?? []).length === 0 ? <p className="m-0 text-xs text-fg-muted">{t('report.deliveriesEmpty')}</p> : (
                <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs">
                  {(deliveries.data?.data ?? []).slice(0, 10).map((d) => (
                    <li key={d.id}>{dateTime(d.runAt)} · {d.recipient.displayName} · {t(`report.delivery.${d.status}`)}{d.reason ? ` (${t(`report.reason.${d.reason as 'error'}`)})` : ''}{d.attached ? ` · ${t('report.attached')}` : ''}</li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}
          <DialogFooter>
            {s ? <Button type="button" variant="ghost" onClick={() => { remove.mutateAsync(report.id).then(() => { toast({ kind: 'success', title: t('report.scheduleRemoved') }); onClose(); }, (e: unknown) => { setError(errorText(e)); }); }}>{t('report.scheduleRemove')}</Button> : null}
            <Button type="button" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
            <Button type="submit" disabled={put.isPending || recipients.length === 0} data-testid="report-schedule-save">{t('report.scheduleSave')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function DeleteDialog({ report, onClose, onDeleted }: { report: Saved; onClose: () => void; onDeleted: () => void }) {
  const { toast } = useToast();
  const del = useDeleteSaved();
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={t('report.deleteTitle', { name: report.name })} description={t('report.deleteBody')} closeLabel={t('common.close')}>
        {error ? <Alert kind="error">{error}</Alert> : null}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="danger" disabled={del.isPending} onClick={() => { del.mutateAsync(report.id).then(() => { toast({ kind: 'success', title: t('report.deleted') }); onDeleted(); }, (e: unknown) => { setError(errorText(e)); }); }}>{t('report.delete')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
