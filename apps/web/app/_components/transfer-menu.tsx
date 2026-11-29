'use client';

import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger, useToast } from '@flexa/ui';
import { Download, Upload } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { requestBlob } from '../../lib/api';
import { useApp } from '../../lib/app-context';
import { errorText } from '../../lib/catalog';
import { t } from '../../lib/i18n';

// Export the list as it is filtered (P11a, docs/p11-plan.md §2), and the way to the import wizard (§3).

const IMPORTABLE = new Set(['contact', 'account', 'lead']);

export function TransferMenu({ type, q, sort }: { type: string; q: string; sort: string }) {
  const { can } = useApp();
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const download = (format: 'csv' | 'xlsx'): void => {
    setBusy(true);
    const params = new URLSearchParams({ format, ...(q ? { q } : {}), ...(sort ? { sort } : {}) });
    requestBlob(`/v1/exports/${type}?${params.toString()}`).then((blob) => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${type}-${new Date().toISOString().slice(0, 10)}.${format}`;
      a.click();
      URL.revokeObjectURL(url);
      toast({ kind: 'success', title: t('transfer.exported') });
    }, (e: unknown) => { toast({ kind: 'error', title: errorText(e) }); }).finally(() => { setBusy(false); });
  };
  return (
    <>
      {can('reports.export') ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="secondary" size="sm" icon={<Download aria-hidden size={14} />} loading={busy} data-testid="export-menu">{t('transfer.export')}</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuLabel>{t('transfer.exportHint')}</DropdownMenuLabel>
            <DropdownMenuItem onSelect={() => { download('csv'); }} data-testid="export-csv">CSV</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => { download('xlsx'); }} data-testid="export-xlsx">Excel (XLSX)</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {IMPORTABLE.has(type) ? (
        <Button asChild variant="ghost" size="sm" icon={<Upload aria-hidden size={14} />}>
          <Link href={`/crm/import?type=${type}`} data-testid="import-link">{t('transfer.import')}</Link>
        </Button>
      ) : null}
    </>
  );
}
