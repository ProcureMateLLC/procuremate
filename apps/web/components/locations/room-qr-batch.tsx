'use client';

import { useEffect, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Logo } from '@/components/brand/logo';
import { Tooltip } from '@/components/ui/tooltip';

export interface BatchRoom {
  id: string;
  name: string;
  /** Building the room sits in, printed under the name so two "Storage" rooms
   *  in different buildings don't produce two identical-looking labels. */
  buildingName?: string;
}

interface Sheet {
  room: BatchRoom;
  url: string;
}

interface Skipped {
  room: BatchRoom;
  why: string;
}

/**
 * Print every room's QR label in one pass (the "Print all" path off the
 * dashboard picker). Hanging codes is a setup chore done once, and doing it a
 * room at a time — open, generate, print, close, repeat — is the kind of
 * multi-step ceremony that stops a facility from ever finishing setup.
 *
 * Each room's permanent token comes from the same POST /api/rooms/[id]/qr the
 * single-room card uses, so a code printed here is the same code printed there
 * and neither invalidates the other. They're requested in parallel and settled
 * individually: one room failing must never cost you the other nineteen, and a
 * room that fails is NAMED rather than quietly missing from the stack — a
 * silently absent label is a room nobody notices is untracked until someone
 * wonders why it never reports.
 *
 * Disabled codes are skipped on purpose. Printing one produces paper that
 * scans to a dead end, which is worse than no paper at all.
 */
export function RoomQrBatch({ rooms, onClose }: { rooms: BatchRoom[]; onClose: () => void }) {
  const [sheets, setSheets] = useState<Sheet[]>([]);
  const [skipped, setSkipped] = useState<Skipped[]>([]);
  const [failed, setFailed] = useState<Skipped[]>([]);
  const [done, setDone] = useState(false);

  useEffect(() => {
    let active = true;
    void (async () => {
      const results = await Promise.allSettled(
        rooms.map(async (room) => {
          const res = await fetch(`/api/rooms/${room.id}/qr`, {
            method: 'POST',
            // Bounded so one unreachable room can't leave the whole sheet
            // spinning with no way to tell which room is stuck.
            signal: AbortSignal.timeout(20000),
          });
          const body = (await res.json().catch(() => null)) as {
            ok?: boolean;
            data?: { url?: string; enabled?: boolean };
            error?: { message?: string };
          } | null;
          if (!res.ok || !body?.ok || !body.data?.url) {
            throw new Error(body?.error?.message ?? 'Could not generate a code.');
          }
          return { room, url: body.data.url, enabled: body.data.enabled !== false };
        }),
      );
      if (!active) return;

      const ok: Sheet[] = [];
      const off: Skipped[] = [];
      const bad: Skipped[] = [];
      results.forEach((r, i) => {
        const room = rooms[i];
        if (!room) return;
        if (r.status === 'rejected') {
          bad.push({
            room,
            why: r.reason instanceof Error ? r.reason.message : 'Could not generate a code.',
          });
        } else if (!r.value.enabled) {
          off.push({ room, why: 'Its code is disabled.' });
        } else {
          ok.push({ room: r.value.room, url: r.value.url });
        }
      });
      setSheets(ok);
      setSkipped(off);
      setFailed(bad);
      setDone(true);
    })();
    return () => {
      active = false;
    };
  }, [rooms]);

  const ready = done && sheets.length > 0;

  return (
    <div
      className="ai-sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Print every room QR code"
      onClick={onClose}
    >
      <div className="ai-sheet room-qr-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="ai-sheet-head">
          <div>
            <div className="ai-sheet-title">Print every room code</div>
            <div className="ai-sheet-sub">
              {done
                ? `${sheets.length} ${sheets.length === 1 ? 'label' : 'labels'}, one per page. Hang each one in its room.`
                : `Generating ${rooms.length} ${rooms.length === 1 ? 'code' : 'codes'}…`}
            </div>
          </div>
          <Tooltip label="Close">
            <button type="button" className="ai-sheet-close" aria-label="Close" onClick={onClose}>
              <svg
                viewBox="0 0 24 24"
                width="18"
                height="18"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
              >
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
          </Tooltip>
        </div>

        <div className="room-qr-mat">
          {!done ? (
            <div className="ai-sheet-sub" aria-live="polite">
              Generating…
            </div>
          ) : (
            <>
              {/* Name what didn't make it. A label missing from a stack of twenty
                  is invisible; a room nobody prints is a room nobody tracks. */}
              {failed.length > 0 && (
                <div className="ai-error" role="alert">
                  Couldn&apos;t generate {failed.length === 1 ? 'a code for' : 'codes for'}{' '}
                  {failed.map((f) => f.room.name).join(', ')}. Print{' '}
                  {failed.length === 1 ? 'it' : 'them'} from the room instead.
                </div>
              )}
              {skipped.length > 0 && (
                <p className="ai-sheet-sub">
                  Skipped {skipped.map((s) => s.room.name).join(', ')} — the code is disabled, so a
                  printed one wouldn&apos;t scan.
                </p>
              )}
              {sheets.length === 0 ? (
                <p className="ai-sheet-sub">Nothing to print.</p>
              ) : (
                <>
                  <div className="room-qr-hint">This is what prints — one per page</div>
                  <div className="room-qr-batch">
                    {sheets.map(({ room, url }) => (
                      <div className="room-qr-label" key={room.id}>
                        <div className="room-qr-lab-top">
                          <Logo tone="navy" withAi height={18} />
                          <span className="room-qr-pill">SCAN TO UPDATE</span>
                        </div>
                        <div className="room-qr-stage">
                          <span className="room-qr-crop tl" />
                          <span className="room-qr-crop tr" />
                          <span className="room-qr-crop bl" />
                          <span className="room-qr-crop br" />
                          <QRCodeSVG value={url} size={176} marginSize={0} />
                        </div>
                        <div className="room-qr-name">{room.name}</div>
                        <div className="room-qr-cap">
                          {room.buildingName ? `${room.buildingName} · ` : ''}
                          Scan with your phone — no login needed.
                        </div>
                        <hr className="room-qr-tear" />
                      </div>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </div>

        <div className="room-qr-actions">
          <button
            type="button"
            className="pm-btn is-aqua"
            disabled={!ready}
            onClick={() => window.print()}
          >
            {ready ? `Print ${sheets.length} ${sheets.length === 1 ? 'label' : 'labels'}` : 'Print'}
          </button>
          <button type="button" className="pm-btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
