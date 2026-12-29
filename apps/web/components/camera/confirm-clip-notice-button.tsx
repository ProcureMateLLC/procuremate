'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { Spinner } from '@/components/ui/spinner';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useToast } from '@/components/ui/toast';
import { CLIP_NOTICE_ACTION_LABEL } from '@/lib/cameras/camera-hub';
import { askClipConsent, recordClipConsent } from '@/lib/cameras/monitoring-request';
import { refreshCameraLiveActivity } from './camera-live-activity';

/**
 * An active camera held for its clip OK: its tile asks the same notice the Cameras
 * list asks, then records the OK. The camera watches after its next configuration
 * update; nothing here resumes or pauses it.
 */
export function ConfirmClipNoticeButton({ cameraId, label }: { cameraId: string; label: string }) {
  const router = useRouter();
  const toast = useToast();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const [sending, setSending] = useState(false);
  // Stay busy until the refreshed page arrives, so the old button never looks usable.
  const [refreshing, startRefresh] = useTransition();
  const busy = sending || refreshing;

  async function confirmNotice() {
    if (!(await askClipConsent(confirm, CLIP_NOTICE_ACTION_LABEL))) return;
    setSending(true);
    try {
      const response = await recordClipConsent(cameraId);
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        toast.error('Could not record your OK', body?.error?.message);
        return;
      }
      await refreshCameraLiveActivity(queryClient);
      toast.success(
        `Notice confirmed for ${label}. It starts watching the next time ProcureMate Desktop checks in.`,
      );
      startRefresh(() => router.refresh());
    } catch {
      toast.error('Could not record your OK');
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
      onClick={() => void confirmNotice()}
    >
      {busy ? <Spinner size="sm" tone="oncolor" label="Recording your OK" /> : null}
      {CLIP_NOTICE_ACTION_LABEL}
    </button>
  );
}
