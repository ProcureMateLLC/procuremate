import { useEffect } from 'react';

import { defaultIosPushRuntime, startIosPushRuntime } from '../lib/notifications/push';
import type { MobileProductQueryScope } from '../lib/query/query-key';

export function PushRegistrationRunner({
  enabled,
  scope,
}: Readonly<{ enabled: boolean; scope: MobileProductQueryScope | null }>) {
  const organizationId = scope?.organizationId;
  const userId = scope?.userId;
  useEffect(() => {
    if (!enabled || organizationId === undefined || userId === undefined) return;
    const controller = startIosPushRuntime(defaultIosPushRuntime);
    void controller.ready.catch(() => undefined);
    return () => controller.remove();
  }, [enabled, organizationId, userId]);

  return null;
}
