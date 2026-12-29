'use client';
import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Image from 'next/image';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Skeleton } from '@/components/ui/skeleton';
import { queryKeys } from '@/lib/query-keys';

interface DetectionData {
  detection: {
    cameraEventId: string;
    inventoryItemId: string;
    quantity: number;
    confidence: number;
    triggeredAt: string;
    /** Fresh-signed by the API on every read — a detection without its photo is never returned. */
    snapshotUrl: string;
    detectionIndex: number;
  };
  total: number;
  index: number;
}

class NoPendingDetectionError extends Error {}

async function fetchDetection(
  itemId: string,
  index: number,
  cameraId: string | null,
): Promise<DetectionData> {
  const query = new URLSearchParams({ index: String(index) });
  if (cameraId) query.set('camera', cameraId);
  const response = await fetch(`/api/inventory/needs-review/${itemId}?${query.toString()}`, {
    cache: 'no-store',
  });
  if (response.status === 404) throw new NoPendingDetectionError('No pending detections');
  if (!response.ok) throw new Error('Could not load detection');
  const body = (await response.json()) as { data: DetectionData };
  return body.data;
}

export function NeedsReviewModal({
  itemId,
  detectionIndex,
}: {
  itemId: string;
  detectionIndex?: string;
}) {
  const router = useRouter();
  const search = useSearchParams();
  const queryClient = useQueryClient();
  const [editingCount, setEditingCount] = useState(false);
  const [editedQty, setEditedQty] = useState<string>('0');
  const idx = Number(detectionIndex ?? 0);
  const cameraId = search.get('camera');
  const reviewKey = [...queryKeys.inventoryReview(itemId, idx), cameraId] as const;
  const detectionQuery = useQuery({
    queryKey: reviewKey,
    queryFn: () => fetchDetection(itemId, idx, cameraId),
    retry: (failureCount, error) => !(error instanceof NoPendingDetectionError) && failureCount < 1,
    staleTime: 0,
  });
  const data = detectionQuery.isError ? null : (detectionQuery.data ?? null);

  // Seed the editable count from each freshly loaded detection — adjusted during render (the documented pattern) instead of a setState-only effect (react-hooks/set-state-in-effect).
  const [seededFor, setSeededFor] = useState<typeof data>(null);
  if (data !== seededFor) {
    setSeededFor(data);
    if (data) setEditedQty(String(data.detection.quantity));
  }

  useEffect(() => {
    if (!(detectionQuery.error instanceof NoPendingDetectionError)) return;
    const timeout = window.setTimeout(() => router.refresh(), 600);
    return () => window.clearTimeout(timeout);
  }, [detectionQuery.error, router]);

  const close = () => {
    const next = new URLSearchParams(search.toString());
    next.delete('review');
    next.delete('detectionIndex');
    router.replace(`?${next.toString()}`, { scroll: false });
  };

  const goto = (newIdx: number) => {
    const next = new URLSearchParams(search.toString());
    next.set('detectionIndex', String(newIdx));
    router.replace(`?${next.toString()}`, { scroll: false });
  };

  const reviewMutation = useMutation({
    mutationFn: async (mode: 'approve' | 'reject') => {
      if (!data || detectionQuery.isFetching) throw new Error('Could not load detection');
      const det = data.detection;
      const detections =
        mode === 'reject'
          ? []
          : [
              {
                inventory_item_id: det.inventoryItemId,
                quantity: editingCount ? Number(editedQty) : det.quantity,
                confidence: det.confidence,
                user_confirmed: true,
              },
            ];
      const response = await fetch(`/api/camera-events/${det.cameraEventId}/review`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          detections,
          ...(mode === 'reject' ? { status: 'rejected' } : {}),
        }),
        cache: 'no-store',
      });
      if (!response.ok) {
        throw new Error(mode === 'approve' ? 'Could not approve' : 'Could not reject');
      }
      return mode;
    },
    onSuccess: async () => {
      setEditingCount(false);
      // The next pending row shifts into this position. Clear every cached page
      // for this item so the removed event cannot be reviewed again while loading.
      await queryClient.resetQueries({ queryKey: reviewKey.slice(0, 2) });
      if (queryClient.getQueryState(reviewKey)?.error instanceof NoPendingDetectionError) close();
      router.refresh();
    },
  });
  const submitting = reviewMutation.isPending || detectionQuery.isFetching;
  const queryError = detectionQuery.error instanceof Error ? detectionQuery.error.message : null;
  const mutationError = reviewMutation.error instanceof Error ? reviewMutation.error.message : null;
  const error = mutationError ?? queryError;

  if (error && !data) {
    return (
      <Backdrop onClose={close}>
        <Card>
          <p style={{ fontSize: 13, color: 'var(--pm-ink-3)' }}>{error}</p>
          {detectionQuery.isError && !(detectionQuery.error instanceof NoPendingDetectionError) ? (
            <button type="button" className="pm-btn" onClick={() => void detectionQuery.refetch()}>
              Retry
            </button>
          ) : null}
        </Card>
      </Backdrop>
    );
  }

  if (!data) {
    return (
      <Backdrop onClose={close}>
        <Card>
          <Skeleton label="Loading camera detection" style={{ height: 220, width: '100%' }} />
        </Card>
      </Backdrop>
    );
  }

  const det = data.detection;
  return (
    <Backdrop onClose={close}>
      <Card>
        <h3 style={{ margin: '0 0 8px' }}>Camera detection</h3>

        <Image
          src={det.snapshotUrl}
          alt="Camera snapshot of the detected change"
          width={1024}
          height={576}
          sizes="(max-width: 480px) 90vw, 396px"
          style={{ width: '100%', height: 'auto', borderRadius: 8, marginBottom: 12 }}
        />

        <div style={{ fontSize: 14, marginBottom: 6 }}>
          Detected: <b>{det.quantity}</b> · confidence {Math.round(det.confidence * 100)}%
        </div>
        <div style={{ fontSize: 12, color: 'var(--pm-ink-3)' }}>
          Triggered {relative(det.triggeredAt)}
        </div>

        {data.total > 1 ? (
          <div
            style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}
          >
            <button
              type="button"
              className="pm-btn"
              onClick={() => goto(Math.max(0, data.index - 1))}
              disabled={submitting || data.index === 0}
            >
              ◂
            </button>
            <span>
              {data.index + 1} of {data.total}
            </span>
            <button
              type="button"
              className="pm-btn"
              onClick={() => goto(Math.min(data.total - 1, data.index + 1))}
              disabled={submitting || data.index >= data.total - 1}
            >
              ▸
            </button>
          </div>
        ) : null}

        {editingCount ? (
          <div style={{ marginTop: 12 }}>
            <input
              type="number"
              min={0}
              value={editedQty}
              onChange={(e) => setEditedQty(e.target.value)}
              style={{ width: 100 }}
            />
          </div>
        ) : null}

        {error ? (
          <div style={{ color: 'var(--pm-err)', fontSize: 13, marginTop: 8 }}>{error}</div>
        ) : null}

        <div style={{ display: 'flex', gap: 8, justifyContent: 'space-between', marginTop: 18 }}>
          <button
            type="button"
            className="pm-btn"
            onClick={() => reviewMutation.mutate('reject')}
            disabled={submitting}
          >
            Reject
          </button>
          <button
            type="button"
            className="pm-btn"
            onClick={() => setEditingCount((v) => !v)}
            disabled={submitting}
          >
            {editingCount ? 'Cancel edit' : 'Edit count'}
          </button>
          <button
            type="button"
            className="pm-btn is-primary"
            onClick={() => reviewMutation.mutate('approve')}
            disabled={submitting}
          >
            Approve
          </button>
        </div>
      </Card>
    </Backdrop>
  );
}

function relative(iso: string) {
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return 'just now';
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return `${h} hour${h === 1 ? '' : 's'} ago`;
}

function Backdrop({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,.42)',
        zIndex: 60,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
      }}
    >
      <div onClick={(e) => e.stopPropagation()} style={{ width: '100%', maxWidth: 440 }}>
        {children}
      </div>
    </div>
  );
}

function Card({ children }: { children: React.ReactNode }) {
  return (
    <div className="pm-card" style={{ padding: 22, background: 'var(--pm-card-bg, #fff)' }}>
      {children}
    </div>
  );
}
