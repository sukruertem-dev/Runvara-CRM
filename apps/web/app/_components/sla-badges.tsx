'use client';

import { Badge } from '@flexa/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Timer } from 'lucide-react';
import { useEffect, useState } from 'react';
import { request } from '../../lib/api';
import { dateTime } from '../../lib/format';
import { t } from '../../lib/i18n';
import { slaState, type SlaTimers } from '../../lib/sla';
import { useRealtimeEvent } from '../../lib/realtime';

// The SLA clocks of a record in its header (case, lead): how long is left, or that the target was missed or met.
// The clock is the server's (sla_timers); the badge only counts down to its target between refreshes.

export function SlaBadges({ recordType, recordId }: { recordType: 'case' | 'lead'; recordId: string }) {
  const qc = useQueryClient();
  const key = ['sla-timers', recordType, recordId] as const;
  const q = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => request<SlaTimers>(`/v1/sla/timers?recordType=${recordType}&recordId=${recordId}`, { signal }),
    // No SLA module or no right: no badge, nothing to retry.
    retry: false,
  });
  useRealtimeEvent((e) => {
    if (e.resource?.type === recordType && e.resource.id === recordId) void qc.invalidateQueries({ queryKey: key });
  });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => { setNow(Date.now()); }, 30_000);
    return () => { window.clearInterval(id); };
  }, []);
  const timers = q.data?.data ?? [];
  if (timers.length === 0) return null;
  return (
    <span className="flex flex-wrap items-center gap-1.5" data-testid="sla-badges">
      {timers.map((x) => {
        const s = slaState(x, now);
        return (
          <Badge key={x.id} tone={s.tone} icon={Timer} data-testid="sla-badge" data-state={s.tone} title={s.target ? t('sla.target', { at: dateTime(s.target) }) : undefined}>
            {s.text}
          </Badge>
        );
      })}
    </span>
  );
}
