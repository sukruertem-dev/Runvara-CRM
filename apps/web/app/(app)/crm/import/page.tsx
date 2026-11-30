'use client';

import { Alert, Badge, Button, ErrorState, Field, Select, Skeleton, useToast } from '@flexa/ui';
import { ArrowLeft, Download, FileUp } from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { errorText } from '../../../../lib/catalog';
import { formatNumber } from '../../../../lib/format';
import { t, type MessageKey } from '../../../../lib/i18n';
import { downloadImportErrors, useCancelImport, useImport, useStartImport, useUploadImport, type RecordImport } from '../../../../lib/transfer';
import { PageContainer } from '../../../_components/app-shell';

// Import wizard (P11a, docs/p11-plan.md §3, AC-F7-3): pick a CSV or XLSX file → check the proposed column mapping
// and the duplicate rule → dry run (nothing written) → run in the background with live progress → failed rows as CSV.

const TYPES = ['contact', 'account', 'lead'] as const;
type ImportType = (typeof TYPES)[number];
const SKIP = '__skip__';
const fieldLabel = (f: string): string => (f.startsWith('custom.') ? f.slice(7) : t(`import.field.${f}` as MessageKey));

export default function ImportPage() {
  return <Suspense fallback={null}><Inner /></Suspense>;
}

function Inner() {
  const sp = useSearchParams();
  const initial = TYPES.includes(sp.get('type') as ImportType) ? (sp.get('type') as ImportType) : 'contact';
  const [type, setType] = useState<ImportType>(initial);
  const [id, setId] = useState<string | null>(null);
  const upload = useUploadImport();
  const current = useImport(id);
  const { toast } = useToast();
  return (
    <PageContainer>
      <Link href={`/crm?type=${type}`} className="mb-3 inline-flex items-center gap-1 text-sm text-fg-muted no-underline hover:text-fg"><ArrowLeft aria-hidden size={14} />{t('import.back')}</Link>
      <h1 className="m-0 mb-1 font-display text-xl font-bold">{t('import.title')}</h1>
      <p className="m-0 mb-4 max-w-2xl text-sm text-fg-muted">{t('import.lead')}</p>
      {!id ? (
        <section aria-labelledby="imp-file" className="flex max-w-xl flex-col gap-3 rounded-card border border-line bg-surface p-4">
          <h2 id="imp-file" className="m-0 text-base font-semibold">{t('import.step1')}</h2>
          <Field label={t('import.type')}>
            <Select aria-label={t('import.type')} value={type} onValueChange={(v) => { setType(v as ImportType); }} options={TYPES.map((x) => ({ value: x, label: t(`import.type.${x}`) }))} />
          </Field>
          <label className="flex cursor-pointer flex-col items-center gap-2 rounded-card border border-dashed border-line-strong bg-subtle p-6 text-center text-sm">
            <FileUp aria-hidden size={24} />
            <span>{upload.isPending ? t('common.loading') : t('import.pick')}</span>
            <span className="text-xs text-fg-muted">{t('import.pickHint')}</span>
            <input type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="sr-only" data-testid="import-file"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                upload.mutateAsync({ type, file }).then((r) => { setId(r.id); }, (x: unknown) => { toast({ kind: 'error', title: errorText(x) }); });
              }} />
          </label>
        </section>
      ) : current.isError ? <ErrorState title={errorText(current.error)} retryLabel={t('common.retry')} onRetry={() => { void current.refetch(); }} />
        : !current.data ? <Skeleton className="h-64 w-full" />
          : <Wizard imp={current.data} onRestart={() => { setId(null); }} />}
    </PageContainer>
  );
}

function Wizard({ imp, onRestart }: { imp: RecordImport; onRestart: () => void }) {
  const start = useStartImport();
  const cancel = useCancelImport();
  const { toast } = useToast();
  const [mapping, setMapping] = useState<Record<string, string>>(imp.mapping);
  const [policy, setPolicy] = useState(imp.duplicatePolicy);
  useEffect(() => { setMapping(imp.mapping); }, [imp.id, imp.mapping]);
  const busy = ['validating', 'queued', 'running'].includes(imp.status);
  const editable = ['uploaded', 'validated', 'failed'].includes(imp.status);
  const used = new Set(Object.values(mapping));
  const go = (mode: 'dry-run' | 'run'): void => {
    start.mutate({ id: imp.id, mode, body: { mapping, duplicatePolicy: policy } }, { onError: (x) => { toast({ kind: 'error', title: errorText(x) }); } });
  };
  const pct = imp.total ? Math.round((imp.processed / imp.total) * 100) : 0;
  return (
    <div className="flex flex-col gap-5">
      <section aria-labelledby="imp-map" className="rounded-card border border-line bg-surface p-4">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h2 id="imp-map" className="m-0 flex-1 text-base font-semibold">{t('import.step2')}</h2>
          <Badge tone="neutral">{imp.fileName}</Badge>
          <Badge tone="info">{t('import.rows', { n: imp.total })}</Badge>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm" data-testid="import-mapping">
            <thead className="text-xs text-fg-muted">
              <tr><th scope="col" className="py-1 pr-3 font-medium">{t('import.column')}</th><th scope="col" className="py-1 pr-3 font-medium">{t('import.sample')}</th><th scope="col" className="py-1 font-medium">{t('import.field')}</th></tr>
            </thead>
            <tbody>
              {imp.headers.map((h, i) => {
                const col = String(i);
                const value = mapping[col] ?? SKIP;
                return (
                  <tr key={col} className="border-t border-line">
                    <td className="py-1.5 pr-3 font-medium">{h}</td>
                    <td className="max-w-56 truncate py-1.5 pr-3 text-fg-muted">{imp.sample.map((r) => r[i] ?? '').filter(Boolean).slice(0, 2).join(' · ')}</td>
                    <td className="py-1.5">
                      <div data-testid={`map-${col}`} className="w-52">
                        <Select aria-label={t('import.fieldFor', { column: h })} value={value} disabled={!editable}
                          onValueChange={(f) => { setMapping((m) => (f === SKIP ? Object.fromEntries(Object.entries(m).filter(([k]) => k !== col)) : { ...m, [col]: f })); }}
                          options={[{ value: SKIP, label: t('import.skip') }, ...imp.fields.filter((f) => f === value || !used.has(f)).map((f) => ({ value: f, label: fieldLabel(f) }))]} />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="mt-3 max-w-sm">
          <Field label={t('import.policy')} hint={t(`import.policyHint.${policy}`)}>
            <Select aria-label={t('import.policy')} value={policy} disabled={!editable} onValueChange={(v) => { setPolicy(v as typeof policy); }}
              options={(['skip', 'update', 'create'] as const).map((p) => ({ value: p, label: t(`import.policy.${p}`) }))} />
          </Field>
        </div>
      </section>

      <section aria-labelledby="imp-run" className="rounded-card border border-line bg-surface p-4" data-testid="import-status">
        <h2 id="imp-run" className="m-0 mb-2 text-base font-semibold">{t('import.step3')}</h2>
        {imp.dryRun && imp.mode === 'run' ? <p className="m-0 mb-2 text-xs text-fg-muted">{t('import.dryRunWas', { created: imp.dryRun.created, failed: imp.dryRun.failed })}</p> : null}
        <p className="m-0 text-sm" data-testid="import-state">
          <Badge tone={imp.status === 'done' || imp.status === 'validated' ? 'success' : imp.status === 'failed' ? 'danger' : busy ? 'warning' : 'neutral'}>{t(`import.status.${imp.status}`)}</Badge>
          {' '}{t('import.progress', { processed: formatNumber(imp.processed), total: formatNumber(imp.total), pct })}
        </p>
        {busy || imp.processed > 0 ? (
          <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-subtle" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={t('import.step3')}>
            <div className="h-full bg-accent transition-all" style={{ width: `${String(pct)}%` }} />
          </div>
        ) : null}
        {imp.processed > 0 ? (
          <dl className="m-0 mt-3 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4" data-testid="import-counts">
            {(['created', 'updated', 'skipped', 'failed'] as const).map((k) => (
              <div key={k} className="rounded-card bg-subtle p-2"><dt className="text-xs text-fg-muted">{t(`import.count.${k}`)}</dt><dd className="m-0 text-lg font-semibold tabular-nums">{formatNumber(imp[k])}</dd></div>
            ))}
          </dl>
        ) : null}
        {imp.error ? <Alert kind="error" className="mt-3">{imp.error}</Alert> : null}
        <div className="mt-3 flex flex-wrap gap-2">
          {editable ? <Button variant="secondary" onClick={() => { go('dry-run'); }} loading={start.isPending} disabled={used.size === 0} data-testid="import-dry">{t('import.dryRun')}</Button> : null}
          {editable ? <Button onClick={() => { go('run'); }} loading={start.isPending} disabled={used.size === 0} data-testid="import-run">{t('import.run')}</Button> : null}
          {busy ? <Button variant="ghost" onClick={() => { cancel.mutate(imp.id); }} loading={cancel.isPending}>{t('import.cancel')}</Button> : null}
          {imp.failed > 0 && !busy ? <Button variant="ghost" icon={<Download aria-hidden size={14} />} onClick={() => { void downloadImportErrors(imp.id); }} data-testid="import-errors">{t('import.errors')}</Button> : null}
          {imp.status === 'done' || imp.status === 'cancelled' ? <Button variant="ghost" onClick={onRestart}>{t('import.another')}</Button> : null}
        </div>
      </section>
    </div>
  );
}
