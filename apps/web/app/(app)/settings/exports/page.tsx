'use client';

import { Button, Checkbox, ErrorState, Field, Input, Skeleton, useToast } from '@flexa/ui';
import { useState } from 'react';
import { useApp } from '../../../../lib/app-context';
import { useConfigLayer, type ConfigLayer } from '../../../../lib/config';
import { t } from '../../../../lib/i18n';
import { PageContainer } from '../../../_components/app-shell';
import { sameJson, SaveConfigDialog, type PendingChange } from '../_parts/config-parts';
import { ReadOnlyNotice, SettingsGate, SettingsHeader } from '../_parts/settings-nav';

// Settings → Report export policy (MGR-07, docs/p11-plan.md §11): who may export, how much, and the watermark.

const KEY = 'reporting.export_policy';
type Policy = { enabled: boolean; maxRows: number; watermark: boolean };

export default function ExportPolicyPage() {
  return (
    <PageContainer>
      <SettingsGate anyOf={['tenant.config.read']} module="reporting_advanced"><Inner /></SettingsGate>
    </PageContainer>
  );
}

function Inner() {
  const layer = useConfigLayer(KEY, 'tenant');
  return (
    <>
      <SettingsHeader title={t('config.key.reporting.export_policy')} lead={t('expol.lead')} />
      {layer.isError ? <ErrorState title={t('error.fallback')} retryLabel={t('common.retry')} onRetry={() => { void layer.refetch(); }} />
        : !layer.data ? <Skeleton className="h-48 w-full" /> : <PolicyForm key={layer.data.version} layer={layer.data} />}
    </>
  );
}

function PolicyForm({ layer }: { layer: ConfigLayer }) {
  const { can } = useApp();
  const { toast } = useToast();
  const readOnly = !can('tenant.config.manage');
  const saved = layer.effective as unknown as Policy;
  const [v, setV] = useState({ ...saved, maxRows: String(saved.maxRows) });
  const [review, setReview] = useState<PendingChange[] | null>(null);
  const value: Policy = { enabled: v.enabled, maxRows: Number(v.maxRows), watermark: v.watermark };
  const unchanged = sameJson(value, { enabled: saved.enabled, maxRows: saved.maxRows, watermark: saved.watermark });
  return (
    <form method="post" data-testid="export-policy-form" onSubmit={(e) => { e.preventDefault(); setReview([{ key: KEY, scope: 'tenant', value, version: layer.version }]); }}>
      {readOnly ? <ReadOnlyNotice /> : null}
      <fieldset disabled={readOnly} className="m-0 flex flex-col gap-4 rounded-card border border-solid border-line bg-surface p-4">
        <label className="inline-flex items-center gap-2 text-sm">
          <Checkbox checked={v.enabled} disabled={readOnly} onCheckedChange={(x) => { setV({ ...v, enabled: x === true }); }} data-testid="export-enabled" />
          {t('expol.enabled')}
        </label>
        <p className="m-0 text-sm text-fg-muted">{t('expol.admin')}</p>
        <Field label={t('config.prop.reporting.export_policy.maxRows')} hint={t('expol.maxRowsHint')}>
          <Input type="number" min={1} max={100_000} required value={v.maxRows} className="max-w-40" onChange={(e) => { setV({ ...v, maxRows: e.target.value }); }} />
        </Field>
        <label className="inline-flex items-center gap-2 text-sm">
          <Checkbox checked={v.watermark} disabled={readOnly} onCheckedChange={(x) => { setV({ ...v, watermark: x === true }); }} />
          {t('expol.watermark')}
        </label>
      </fieldset>
      {readOnly ? null : (
        <div className="mt-6 flex justify-end">
          <Button type="submit" disabled={unchanged} data-testid="export-policy-save">{t('policy.review')}</Button>
        </div>
      )}
      {review ? <SaveConfigDialog changes={review} onClose={() => { setReview(null); }} onSaved={() => { setReview(null); toast({ kind: 'success', title: t('settings.saved') }); }} /> : null}
    </form>
  );
}
