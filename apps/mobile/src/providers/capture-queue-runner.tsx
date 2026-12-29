import { useEffect } from 'react';

import { CaptureQueueStartupCancelledError } from '../lib/offline/capture-queue';
import { startRuntimeCaptureQueue } from '../lib/offline/runtime-capture-queue';
import type { MobileProductQueryScope } from '../lib/query/query-key';

/**
 * Runs the durable capture-upload queue for the signed-in user and organization.
 *
 * Mounted for the whole authenticated tree rather than the Scan screen, so a
 * capture taken and then navigated away from still finishes uploading, and a
 * capture buffered offline drains as soon as connectivity returns. Renders
 * nothing; a tenant transition tears the previous scope's orchestrator down
 * before starting the next one.
 */
export function CaptureQueueRunner({
  scope,
}: Readonly<{ scope: MobileProductQueryScope | null }>): null {
  const organizationId = scope?.organizationId ?? null;
  const userId = scope?.userId ?? null;

  useEffect(() => {
    if (organizationId === null || userId === null) return;

    let lifecycle: Awaited<ReturnType<typeof startRuntimeCaptureQueue>> | null = null;
    let cancelled = false;

    void startRuntimeCaptureQueue({ organizationId, userId })
      .then((started) => {
        if (cancelled) started.remove();
        else lifecycle = started;
      })
      .catch((error: unknown) => {
        // A sign-out or tenant switch during startup cancels by design.
        if (error instanceof CaptureQueueStartupCancelledError) return;
        console.warn('Capture queue could not start', error);
      });

    return () => {
      cancelled = true;
      lifecycle?.remove();
    };
  }, [organizationId, userId]);

  return null;
}
