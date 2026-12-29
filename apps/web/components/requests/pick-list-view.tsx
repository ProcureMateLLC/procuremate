'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';
import { useRequestPost } from './use-request-post';
import { relativeAge } from '@/lib/requests/relative-age';
import type { PickGroup, PickLine } from '@/lib/requests/pick-list';

/**
 * The pick list (PM-347): what's approved and leaving the hub, grouped by where it's
 * going. Approval was a promise; this is packing it. Check a line off to mark it sent —
 * which flips the asker's view to "on its way" and moves NO counts. Counts settle only
 * when the asker confirms arrival by rescanning their room.
 *
 * Rows still to send lead; ones already in transit show below, greyed, so you can see
 * what you're still waiting on the asker to confirm. `router.refresh()` after each send
 * keeps the list honest rather than guessing optimistically.
 */
export function PickListView({ groups }: { groups: PickGroup[] }) {
  const toast = useToast();
  const router = useRouter();
  const post = useRequestPost();
  const [busy, setBusy] = useState<string | null>(null);

  if (groups.length === 0) return null;

  async function markSent(key: string, requestIds: string[], label: string) {
    if (busy || requestIds.length === 0) return;
    setBusy(key);
    try {
      if (!(await post('/api/requests/mark-sent', { requestIds }))) return;
      toast.success(
        requestIds.length === 1 ? 'Marked sent' : `Marked ${requestIds.length} sent`,
        `${label} — the asker sees it's on its way.`,
      );
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="req-ledger" aria-label="Pick list">
      <div className="mb-6 mt-2">
        <h2 className="pm-type-title-2">To send</h2>
        <p className="pm-type-callout mt-1 text-ink-2">
          Approved and waiting to go out. Check off what you pack.
        </p>
      </div>

      {groups.map((group) => {
        const toSendIds = group.lines
          .filter((l) => l.status === 'approved')
          .map((l) => l.requestId);
        const place = group.buildingName
          ? `${group.roomName} · ${group.buildingName}`
          : group.roomName;
        return (
          <section key={group.toRoomId} className="req-group">
            <div className="req-group-head">
              <h3 className="req-group-name">{place}</h3>
              {group.toSend > 0 && (
                <span className="pm-pill is-violet">{group.toSend} to send</span>
              )}
              {/* Mark-all earns its place only past a single row. */}
              {group.toSend > 1 && (
                <button
                  type="button"
                  className="pm-btn is-ghost"
                  disabled={busy !== null}
                  onClick={() => void markSent(`all-${group.toRoomId}`, toSendIds, place)}
                >
                  {busy === `all-${group.toRoomId}` ? 'Sending…' : `Mark all ${group.toSend} sent`}
                </button>
              )}
            </div>

            <div className="req-group-body">
              {group.lines.map((line) => (
                <PickRow
                  key={line.requestId}
                  line={line}
                  busy={busy}
                  onMarkSent={() => void markSent(line.requestId, [line.requestId], place)}
                />
              ))}
            </div>
          </section>
        );
      })}
    </section>
  );
}

function PickRow({
  line,
  busy,
  onMarkSent,
}: {
  line: PickLine;
  busy: string | null;
  onMarkSent: () => void;
}) {
  const working = busy === line.requestId;
  const sent = line.status === 'in_transit';
  return (
    <div className={`req-row ${sent ? 'is-short' : ''}`}>
      <span className="req-avatar" aria-hidden>
        {initials(line.requestedBy)}
      </span>
      <div className="req-main">
        <div className="req-item">
          {line.productName}
          <span className="req-qty"> — {line.quantity}</span>
        </div>
        <div className="req-meta">
          <span className="req-who">
            for {line.requestedBy} · asked {relativeAge(line.requestedAt)} ago
          </span>
          {sent ? (
            <span className="pm-pill is-aqua">On its way</span>
          ) : (
            <span className="pm-pill">To send</span>
          )}
        </div>
      </div>
      <div className="req-actions">
        {sent ? (
          <span className="req-who">Waiting on arrival</span>
        ) : (
          <button
            type="button"
            className="pm-btn is-primary"
            disabled={busy !== null}
            onClick={onMarkSent}
          >
            {working ? 'Sending…' : 'Mark sent'}
          </button>
        )}
      </div>
    </div>
  );
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  const first = parts[0]?.[0] ?? '';
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
  return (first + last).toUpperCase();
}
