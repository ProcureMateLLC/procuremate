'use client';

import { useRef, useState, type CSSProperties } from 'react';

export interface WatchedAreaBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Draw a replacement area on a frozen frame; only Save changes the camera. */
export function WatchedAreaEditor({
  cameraId,
  imageUrl,
  onDone,
  box,
  setBox,
}: {
  cameraId: string;
  imageUrl: string;
  onDone: () => void;
  box: WatchedAreaBox | null;
  setBox: (box: WatchedAreaBox) => void;
}) {
  const start = useRef<{ x: number; y: number } | null>(null);
  const [ratio, setRatio] = useState(16 / 9);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save() {
    if (!box || saving) return;
    setSaving(true);
    setError(null);
    try {
      const response = await fetch('/api/ui/cameras/monitoring-area', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ camera_id: cameraId, bounding_box: box }),
      });
      const result = (await response.json()) as { ok?: boolean; error?: { message?: string } };
      if (!response.ok || !result.ok)
        throw new Error(result.error?.message ?? 'Could not save. Try again.');
      onDone();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save. Try again.');
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="cam-area-editor ph-no-capture sentry-block">
      <p className="cam-card-copy">
        Draw a new box around the shelf to watch, or use the fields below.
      </p>
      <div className="cam-area-stage">
        <div
          className="cam-area-canvas"
          style={{ '--cam-frame-ratio': ratio } as CSSProperties}
          onPointerDown={(event) => {
            if (saving) return;
            const rect = event.currentTarget.getBoundingClientRect();
            start.current = {
              x: (event.clientX - rect.left) / rect.width,
              y: (event.clientY - rect.top) / rect.height,
            };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (!start.current || saving) return;
            const rect = event.currentTarget.getBoundingClientRect();
            const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
            const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
            setBox({
              x: Math.min(x, start.current.x),
              y: Math.min(y, start.current.y),
              width: Math.abs(x - start.current.x),
              height: Math.abs(y - start.current.y),
            });
          }}
          onPointerUp={() => {
            start.current = null;
          }}
          onPointerCancel={() => {
            start.current = null;
          }}
        >
          {/* Local camera frame; no image upload. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={imageUrl}
            alt="Draw the shelf area to watch"
            draggable={false}
            onLoad={(event) => {
              const image = event.currentTarget;
              if (image.naturalHeight) setRatio(image.naturalWidth / image.naturalHeight);
            }}
          />
          {box ? (
            <div
              className="cam-area-outline"
              style={{
                left: `${box.x * 100}%`,
                top: `${box.y * 100}%`,
                width: `${box.width * 100}%`,
                height: `${box.height * 100}%`,
              }}
            />
          ) : null}
        </div>
      </div>
      <details>
        <summary>Adjust with numbers</summary>
        <div className="cam-area-fields">
          {(['x', 'y', 'width', 'height'] as const).map((key) => (
            <label key={key}>
              {{ x: 'Left', y: 'Top', width: 'Width', height: 'Height' }[key]} %
              <input
                type="number"
                min={0}
                max={100}
                value={Math.round((box?.[key] ?? 0) * 100)}
                disabled={saving}
                onChange={(event) =>
                  setBox({
                    ...(box ?? { x: 0, y: 0, width: 0, height: 0 }),
                    [key]: Number(event.target.value) / 100,
                  })
                }
              />
            </label>
          ))}
        </div>
      </details>
      {error ? <p role="alert">{error}</p> : null}
      <div className="cam-helper-actions">
        <button
          className="pm-btn is-primary"
          disabled={
            !box ||
            saving ||
            box.width < 0.05 ||
            box.height < 0.05 ||
            box.x + box.width > 1 ||
            box.y + box.height > 1
          }
          onClick={() => void save()}
        >
          {saving ? 'Saving…' : 'Save watched area'}
        </button>
        <button className="pm-btn" disabled={saving} onClick={onDone}>
          Cancel
        </button>
      </div>
    </div>
  );
}
