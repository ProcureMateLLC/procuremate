import { useEffect } from 'react';

import { startRuntimeInvoiceQueue } from '../lib/offline/runtime-invoice-queue';
import type { MobileProductQueryScope } from '../lib/query/query-key';

export function InvoiceQueueRunner({
  scope,
}: Readonly<{ scope: MobileProductQueryScope | null }>): null {
  const organizationId = scope?.organizationId ?? null;
  const userId = scope?.userId ?? null;

  useEffect(() => {
    if (organizationId === null || userId === null) return;
    let lifecycle: Awaited<ReturnType<typeof startRuntimeInvoiceQueue>> | null = null;
    let cancelled = false;
    void startRuntimeInvoiceQueue({ organizationId, userId })
      .then((started) => {
        if (cancelled) started.remove();
        else lifecycle = started;
      })
      .catch((error: unknown) => console.warn('Invoice queue could not start', error));
    return () => {
      cancelled = true;
      lifecycle?.remove();
    };
  }, [organizationId, userId]);

  return null;
}
