'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { Spinner } from '@/components/ui/spinner';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useToast } from '@/components/ui/toast';
import { askClipConsent, resumeCameraMonitoring } from '@/lib/cameras/monitoring-request';
import { refreshCameraLiveActivity } from './camera-live-activity';

/** A paused camera's tile offers the hub's own next action: resume monitoring. */
export function ResumeMonitoringButton({
  cameraId,
  clipConsentNeeded = false,
}: {
  cameraId: string;
  /** The camera's clip OK is missing or older than the current notice. */
  clipConsentNeeded?: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const [sending, setSending] = useState(false);
  // Stay busy until the refreshed page arrives, so the old Resume never looks usable.
  const [refreshing, startRefresh] = useTransition();
  const busy = sending || refreshing;

  async function resume() {
    // The same notice the Cameras list shows: resuming never skips the clip OK.
    if (clipConsentNeeded && !(await askClipConsent(confirm, 'Resume monitoring'))) return;
    setSending(true);
    try {
      const response = await resumeCameraMonitoring(cameraId, clipConsentNeeded);
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        toast.error('Could not resume monitoring', body?.error?.message);
        return;
      }
      // The tile also reads the pause from the live activity feed (the room page has no
      // hub), so record the resume in it and re-read it now rather than on its next
      // 5 s poll. The recorded answer holds even if that read fails.
      await refreshCameraLiveActivity(queryClient, { cameraId, paused: false });
      toast.success('Monitoring resumed');
      startRefresh(() => router.refresh());
    } catch {
      toast.error('Could not resume monitoring');
    } finally {
      setSending(false);
    }
  }

  return (
    <button
      type="button"
      className="pm-btn is-aqua"
      aria-busy={busy}
      disabled={busy}
      onClick={() => void resume()}
    >
      {busy ? <Spinner size="sm" tone="oncolor" label="Resuming monitoring" /> : null}
      Resume monitoring
    </button>
  );
}
