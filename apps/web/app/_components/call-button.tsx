'use client';

import { IconButton, useToast } from '@flexa/ui';
import { PhoneCall } from 'lucide-react';
import { useApp } from '../../lib/app-context';
import { errorText } from '../../lib/catalog';
import { t } from '../../lib/i18n';
import { useClickToCall } from '../../lib/telephony';

/** Click-to-call (CC-06): the server checks the do-not-call list, consent and calling hours; a refusal shows why. */
export function CallButton({ type, id, pointId, number }: { type: 'contact' | 'account' | 'lead'; id: string; pointId: string; number: string }) {
  const { can } = useApp();
  const call = useClickToCall();
  const { toast } = useToast();
  if (!can('call_center.call.place')) return null;
  return (
    <IconButton size="sm" label={t('call.dial', { number })} loading={call.isPending} data-testid="call-dial"
      onClick={() => {
        call.mutateAsync({ related: { type, id }, contactPointId: pointId }).then(
          () => { toast({ kind: 'success', title: t('call.dialing', { number }) }); },
          (e: unknown) => { toast({ kind: 'error', title: errorText(e) }); },
        );
      }}>
      <PhoneCall aria-hidden size={14} />
    </IconButton>
  );
}
