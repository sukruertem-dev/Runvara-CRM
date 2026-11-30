'use client';

import { Badge, EmptyState, ErrorState, Input, SegmentBadge, Skeleton } from '@flexa/ui';
import { Search } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { errorText } from '../../../lib/catalog';
import { t } from '../../../lib/i18n';
import { recordPath } from '../../../lib/notifications';
import { useGlobalSearch, type SearchHit } from '../../../lib/search';
import { PageContainer } from '../../_components/app-shell';
import { Highlighted } from '../../_components/highlighted';

// Search (P11a, docs/p11-plan.md §1): tasks and CRM records the caller may read, grouped by type, the matched words
// marked. A record the caller cannot read is never here.

const ORDER = ['contact', 'account', 'lead', 'opportunity', 'case', 'task'] as const;

export default function SearchPage() {
  return <Suspense fallback={null}><Inner /></Suspense>;
}

function Inner() {
  const params = useSearchParams();
  const router = useRouter();
  const [q, setQ] = useState(params.get('q') ?? '');
  const [term, setTerm] = useState(q);
  useEffect(() => {
    const h = setTimeout(() => {
      setTerm(q);
      router.replace(q.trim() ? `/search?q=${encodeURIComponent(q.trim())}` : '/search');
    }, 250);
    return () => { clearTimeout(h); };
  }, [q, router]);
  const search = useGlobalSearch(term, { limit: 20 });
  const groups = ORDER.map((type) => ({ type, hits: (search.data?.data ?? []).filter((d) => d.type === type) })).filter((g) => g.hits.length);
  return (
    <PageContainer>
      <h1 className="m-0 mb-3 font-display text-xl font-bold">{t('search.title')}</h1>
      <div className="mb-4 max-w-xl">
        <Input type="search" value={q} onChange={(e) => { setQ(e.target.value); }} placeholder={t('search.placeholder')} aria-label={t('search.title')} autoFocus data-testid="search-input" />
        <p className="m-0 mt-1 text-xs text-fg-muted">{t('search.hint')}</p>
      </div>
      {term.trim().length < 2 ? <EmptyState icon={Search} title={t('search.start')} description={t('search.startBody')} />
        : search.isError ? <ErrorState title={errorText(search.error)} retryLabel={t('common.retry')} onRetry={() => { void search.refetch(); }} />
          : !search.data ? <Skeleton className="h-40 w-full" />
            : groups.length === 0 ? <EmptyState icon={Search} title={t('search.none', { q: term.trim() })} description={t('search.noneBody')} />
              : (
                <div className="flex flex-col gap-5" data-testid="search-results">
                  {groups.map((g) => (
                    <section key={g.type} aria-labelledby={`sr-${g.type}`}>
                      <h2 id={`sr-${g.type}`} className="m-0 mb-2 text-sm font-semibold text-fg-muted">{t(`search.type.${g.type}`)} · {g.hits.length}</h2>
                      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                        {g.hits.map((h) => <Hit key={h.id} hit={h} />)}
                      </ul>
                    </section>
                  ))}
                </div>
              )}
    </PageContainer>
  );
}

function Hit({ hit }: { hit: SearchHit }) {
  const href = recordPath(hit.type, hit.id) ?? '#';
  return (
    <li>
      <Link href={href} className="block rounded-card border border-line bg-surface px-3 py-2 text-sm no-underline hover:bg-subtle" data-testid="search-hit">
        <span className="flex flex-wrap items-center gap-2">
          <span className="flex-1 font-medium text-fg"><Highlighted parts={hit.title} /></span>
          {hit.via === 'contact_point' ? <Badge tone="info">{t('search.viaContact')}</Badge> : hit.via === 'fuzzy' ? <Badge tone="neutral">{t('search.viaFuzzy')}</Badge> : null}
          {hit.segment === 'b2b' || hit.segment === 'b2c' ? <SegmentBadge segment={hit.segment} label={hit.segment.toUpperCase()} /> : null}
        </span>
        {hit.snippet ? <span className="mt-0.5 block text-xs text-fg-muted"><Highlighted parts={hit.snippet} /></span> : null}
      </Link>
    </li>
  );
}
