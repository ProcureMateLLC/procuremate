'use client';

/**
 * The full story behind one Activity event (PM-434). Clicking a rail card or a
 * list row opens this: what changed, where, by whom, when — and for a
 * camera-driven event, the picture the camera captured, because the operator
 * should see what the system saw before trusting or disputing a change.
 *
 * Pure presentation over the serialized `TimelineRow`; the snapshot comes in
 * two shapes (see `TimelineSnapshot`) matching the two camera ledgers.
 */

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DetectionThumbnail } from '@/components/inventory/detection-thumbnail';
import { useToast } from '@/components/ui/toast';
import { timelineTone, type TimelineRow } from './history-timeline';

// Rendered only after a click, so locale/time APIs can't cause a hydration
// mismatch here the way they can in the always-rendered timeline.
function fullWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/**
 * A webcam capture's snapshot. Unlike an agent inference — which stores a
 * durable path the thumbnail route re-signs on demand — these are stored as a
 * signed URL with a 30-day life, while Activity reaches back further than that.
 * An expired link must say so, not leave a broken image under the heading
 * "What the camera saw".
 */
function WebcamSnapshot({ url }: { url: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return <span className="hx-detail-no-image">This snapshot is no longer available.</span>;
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={url}
      alt="Camera snapshot for this event"
      className="inv-camera-review-image"
      loading="eager"
      decoding="async"
      onError={() => setFailed(true)}
    />
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="hx-detail-fact">
      <span className="hx-detail-fact-label">{label}</span>
      <span className="hx-detail-fact-value">{children}</span>
    </div>
  );
}

/**
 * Machine writes stamp their proof into `notes` as JSON (vision_verified,
 * room_qr, undo_correction …). That is provenance for the database, not a note
 * for a person — showing raw JSON under "Note" is exactly the system-log feel
 * Activity is meant to avoid. Only human-typed text renders.
 */
function humanNote(note: string | null | undefined): string | null {
  const trimmed = note?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(trimmed);
      return null;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function EventDetailDialog({
  row,
  onClose,
}: {
  row: TimelineRow | null;
  onClose: () => void;
}) {
  const tone = row ? timelineTone(row) : 'neutral';
  const router = useRouter();
  const toast = useToast();
  const [undoing, setUndoing] = useState(false);

  // Reverse every raw change behind this entry (a grouped burst carries them
  // all). Sequential on purpose: if one id fails the honest report is "some of
  // it is undone", not a half-hidden partial success.
  async function undoRow(ids: string[]) {
    setUndoing(true);
    let done = 0;
    try {
      for (const id of ids) {
        const res = await fetch(`/api/inventory/changes/${id}/undo`, { method: 'POST' });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as {
            error?: { message?: string };
          } | null;
          const message = body?.error?.message ?? 'The change could not be undone.';
          toast.error(
            done > 0 ? `Undid ${done} of ${ids.length} changes` : 'Nothing was undone',
            message,
          );
          return;
        }
        done += 1;
      }
      toast.success('Count put back', 'The entry stays in Activity, marked as corrected.');
      onClose();
    } finally {
      setUndoing(false);
      router.refresh();
    }
  }

  return (
    <Dialog
      open={row !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {row ? (
        <DialogContent className="hx-detail">
          <DialogHeader>
            <DialogTitle>{row.name}</DialogTitle>
          </DialogHeader>

          <div className="hx-detail-tags">
            <span className={`hx-src hx-src--${tone}`}>
              {row.kind === 'transfer' ? 'Transfer' : (row.sourceLabel ?? 'Unknown')}
            </span>
            {row.count && row.count > 1 ? (
              <span className="hx-badge" title={`${row.count} changes grouped`}>
                {row.count}× grouped
              </span>
            ) : null}
            {row.undone ? (
              <span className="hx-badge" title="A correction reversed this entry">
                Undone
              </span>
            ) : null}
            {row.undoOfChangeId ? (
              <span className="hx-badge" title="This entry put a count back">
                Undo of an earlier entry
              </span>
            ) : null}
          </div>

          <div className="hx-detail-facts">
            {row.kind === 'transfer' ? (
              <Fact label="What happened">
                Moved {row.quantity} {row.quantity === 1 ? 'unit' : 'units'} from{' '}
                {row.fromRoomName ?? '—'} to {row.toRoomName ?? '—'}
              </Fact>
            ) : row.kind === 'camera_info' ? (
              <Fact label="What happened">{row.detail}</Fact>
            ) : (
              <Fact label="Count">
                <span className="tabular-nums">
                  {row.before ?? 0} → {row.after ?? 0}
                </span>
                <span className={`hx-delta hx-delta--${tone}`}>
                  {(row.delta ?? 0) > 0 ? '+' : ''}
                  {row.delta}
                </span>
              </Fact>
            )}
            {row.kind !== 'transfer' && row.roomName ? (
              <Fact label="Room">{row.roomName}</Fact>
            ) : null}
            {/* The pill above already names the source, so an actor-less row
                says who only when that adds something — otherwise a manual
                adjustment reads "Manual adjustment" twice, the same doubling
                PM-434 removed from the list row. */}
            {row.actorName ? (
              <Fact label="By">{row.actorName}</Fact>
            ) : row.kind === 'transfer' ? (
              <Fact label="By">System</Fact>
            ) : row.source === 'camera' ? (
              <Fact label="By">Camera (automatic)</Fact>
            ) : null}
            <Fact label="When">{fullWhen(row.when)}</Fact>
            {row.kind === 'change' && humanNote(row.note) ? (
              <Fact label="Note">{humanNote(row.note)}</Fact>
            ) : null}
          </div>

          {row.snapshot ? (
            <div className="hx-detail-snapshot">
              <span className="hx-detail-fact-label">What the camera saw</span>
              {row.snapshot.kind === 'inference' ? (
                <DetectionThumbnail
                  resultId={row.snapshot.resultId}
                  initialUrl={row.snapshot.initialUrl}
                  hasDurablePath={row.snapshot.hasDurablePath}
                  eager
                />
              ) : (
                <WebcamSnapshot url={row.snapshot.url} />
              )}
            </div>
          ) : row.source === 'camera' ? (
            <div className="hx-detail-snapshot">
              <span className="hx-detail-fact-label">What the camera saw</span>
              <span className="hx-detail-no-image">No image was stored for this event.</span>
            </div>
          ) : null}

          <div className="hx-detail-actions">
            {row.kind === 'change' && row.undoIds?.length ? (
              <button
                type="button"
                className="pm-btn"
                disabled={undoing}
                onClick={() => void undoRow(row.undoIds!)}
              >
                {undoing ? 'Undoing…' : 'Undo this change'}
              </button>
            ) : null}
            {row.kind === 'change' && row.itemId ? (
              <Link href={`/inventory/${row.itemId}`} className="pm-btn is-primary">
                Open item
              </Link>
            ) : null}
            {row.kind !== 'transfer' && row.roomId ? (
              <Link href={`/locations/${row.roomId}`} className="pm-btn">
                Open room
              </Link>
            ) : null}
            {row.kind === 'transfer' && row.toRoomId ? (
              <Link href={`/locations/${row.toRoomId}`} className="pm-btn">
                Open receiving room
              </Link>
            ) : null}
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
