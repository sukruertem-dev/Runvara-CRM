'use client';

import { Button, Field, Input, useToast } from '@flexa/ui';
import { useState } from 'react';
import { useConfigLayer, type ConfigLayer } from '../../../../lib/config';
import { t } from '../../../../lib/i18n';
import { sameJson, SaveConfigDialog, type PendingChange } from '../_parts/config-parts';

// Retention periods (KVKK/GDPR, B144): the daily job deletes what is older.

const KEY = 'privacy.retention';
type Periods = { readNotificationsDays: number; importFilesDays: number };

export function Retention() {
  const layer = useConfigLayer(KEY, 'tenant');
  if (!layer.data) return null;
  return (
    <section className="mb-6 rounded-card border border-line bg-surface p-4" aria-labelledby="ret-title" data-testid="data-retention">
      <h2 id="ret-title" className="m-0 text-base font-semibold">{t('config.key.privacy.retention')}</h2>
      <p className="m-0 mb-3 mt-1 max-w-2xl text-sm text-fg-muted">{t('data.retention.body')}</p>
      <RetentionForm key={layer.data.version} layer={layer.data} />
    </section>
  );
}

function RetentionForm({ layer }: { layer: ConfigLayer }) {
  const { toast } = useToast();
  const saved = layer.effective as unknown as Periods;
  const [notifications, setNotifications] = useState(String(saved.readNotificationsDays));
  const [imports, setImports] = useState(String(saved.importFilesDays));
  const [review, setReview] = useState<PendingChange[] | null>(null);
  const value: Periods = { readNotificationsDays: Number(notifications), importFilesDays: Number(imports) };
  const unchanged = sameJson(value, { readNotificationsDays: saved.readNotificationsDays, importFilesDays: saved.importFilesDays });
  return (
    <>
      <form method="post" className="flex max-w-md flex-col gap-3" onSubmit={(e) => { e.preventDefault(); setReview([{ key: KEY, scope: 'tenant', value, version: layer.version }]); }}>
        <Field label={t('config.prop.privacy.retention.readNotificationsDays')} hint={t('data.retention.range', { min: '30', max: '3650' })}>
          <Input type="number" min={30} max={3650} required value={notifications} className="max-w-32" onChange={(e) => { setNotifications(e.target.value); }} />
        </Field>
        <Field label={t('config.prop.privacy.retention.importFilesDays')} hint={t('data.retention.range', { min: '1', max: '365' })}>
          <Input type="number" min={1} max={365} required value={imports} className="max-w-32" onChange={(e) => { setImports(e.target.value); }} />
        </Field>
        <div><Button type="submit" size="sm" disabled={unchanged} data-testid="retention-save">{t('policy.review')}</Button></div>
      </form>
      {review ? <SaveConfigDialog changes={review} onClose={() => { setReview(null); }} onSaved={() => { setReview(null); toast({ kind: 'success', title: t('settings.saved') }); }} /> : null}
    </>
  );
}
