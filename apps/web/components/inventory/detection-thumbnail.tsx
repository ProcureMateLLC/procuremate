'use client';

import { useCallback, useEffect, useState, useRef } from 'react';

export function DetectionThumbnail({
  resultId,
  initialUrl,
  hasDurablePath,
  eager = false,
}: {
  resultId: string;
  initialUrl: string | null;
  hasDurablePath: boolean;
  eager?: boolean;
}) {
  const [url, setUrl] = useState(initialUrl);
  const [failed, setFailed] = useState(false);
  // One-shot guard, read only by the effect and the onError handler — a ref,
  // so arming it inside refresh() is not a setState in an effect's sync body.
  const refreshAttempted = useRef(false);

  const refresh = useCallback(async () => {
    refreshAttempted.current = true;
    try {
      const response = await fetch(`/api/inference-results/${resultId}/thumbnail`, {
        cache: 'no-store',
      });
      const body = (await response.json().catch(() => null)) as {
        ok: true;
        data: { url: string };
      } | null;
      if (!response.ok || !body?.ok) {
        setFailed(true);
        return;
      }
      setUrl(body.data.url);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [resultId]);

  useEffect(() => {
    if (eager && !url && hasDurablePath && !refreshAttempted.current) void refresh();
  }, [eager, hasDurablePath, refresh, url]);

  if (!url && !hasDurablePath) return null;
  if (!url || failed) {
    if (eager && !failed) {
      return <span className="inv-camera-review-image-loading">Loading image…</span>;
    }
    return (
      <button type="button" className="pm-btn shrink-0" onClick={() => void refresh()}>
        Load image
      </button>
    );
  }
  // The signed URL is short-lived and refreshed through the authenticated route.

  return (
    <img
      src={url}
      alt="Camera evidence for this inventory change"
      width={960}
      height={540}
      loading={eager ? 'eager' : 'lazy'}
      fetchPriority={eager ? 'high' : 'auto'}
      decoding="async"
      className="inv-camera-review-image"
      onError={() => {
        if (refreshAttempted.current) {
          setFailed(true);
          return;
        }
        void refresh();
      }}
    />
  );
}
