'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import type { PickerBuilding } from '@/lib/locations/qr-picker';
import { RoomQrCard } from '@/components/locations/room-qr-card';
import { RoomQrBatch, type BatchRoom } from '@/components/locations/room-qr-batch';

const SEEN_INTRO_KEY = 'pm.qr.seenIntro';

/**
 * Dashboard QR entry point. A "QR codes" button in the Home action row opens a
 * room picker; picking a room hands off to the existing printable RoomQrCard, and
 * "Print all" hands off to RoomQrBatch. First open shows the three-step hang-it-up
 * instructions, then remembers you've seen them. This is the print/hang flow (the
 * aqua lead of the row); the separate neutral "Make a request" button is what
 * actually asks the hub for stock.
 */
export function QrLauncher({
  buildings,
  initialOpen = false,
}: {
  buildings: PickerBuilding[];
  /** Opens the existing picker for trusted deep links such as Argus `?qr=1`. */
  initialOpen?: boolean;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [showIntro, setShowIntro] = useState(false);
  const [room, setRoom] = useState<{ id: string; name: string } | null>(null);
  const [batchOpen, setBatchOpen] = useState(false);
  const handledInitialOpen = useRef(false);

  // Every real room, flattened, each carrying its building so two rooms named
  // "Storage" don't print two labels you can't tell apart.
  const allRooms: BatchRoom[] = buildings.flatMap((b) =>
    b.rooms.map((r) => ({ id: r.id, name: r.name, buildingName: b.name })),
  );

  const openPicker = useCallback(() => {
    // Read the intro flag at open time so the very first open shows it, and
    // stamp it so later opens are lean. Guarded for SSR safety.
    const seen = typeof window !== 'undefined' && window.localStorage.getItem(SEEN_INTRO_KEY);
    setShowIntro(!seen);
    if (!seen && typeof window !== 'undefined') {
      window.localStorage.setItem(SEEN_INTRO_KEY, '1');
    }
    setPickerOpen(true);
  }, []);

  useEffect(() => {
    if (!initialOpen || handledInitialOpen.current) return;
    handledInitialOpen.current = true;
    // Use the same entry function as the visible button so a deep link keeps
    // the first-open instructions and stamps the same seen flag.
    openPicker();
  }, [initialOpen, openPicker]);

  function pickRoom(r: { id: string; name: string }) {
    setPickerOpen(false);
    setRoom(r);
  }

  return (
    <>
      <button type="button" className="pm-btn is-aqua" onClick={openPicker}>
        <svg
          viewBox="0 0 24 24"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          aria-hidden="true"
          style={{ marginRight: 6 }}
        >
          <rect x="3" y="3" width="7" height="7" rx="1" />
          <rect x="14" y="3" width="7" height="7" rx="1" />
          <rect x="3" y="14" width="7" height="7" rx="1" />
          <path d="M14 14h3v3M21 21v.01M17 21h.01M21 17h.01" />
        </svg>
        QR codes
      </button>

      {pickerOpen && (
        <div
          className="ai-sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Choose a room for its QR code"
          onClick={() => setPickerOpen(false)}
        >
          <div className="ai-sheet pm-qr-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="ai-sheet-head">
              <div>
                <div className="ai-sheet-title">Print a room QR code</div>
                <div className="ai-sheet-sub">Pick the room this code will hang in.</div>
              </div>
              {/* Hanging codes is a one-time setup chore. Doing it a room at a
                  time — open, generate, print, close, repeat — is how setup
                  stalls half-finished, so offer the whole stack in one go. */}
              {allRooms.length > 1 && (
                <button
                  type="button"
                  className="pm-btn"
                  style={{ marginLeft: 'auto', flex: '0 0 auto' }}
                  onClick={() => {
                    setPickerOpen(false);
                    setBatchOpen(true);
                  }}
                >
                  Print all {allRooms.length}
                </button>
              )}
            </div>

            <div className="pm-qr-picker-body">
              {showIntro && (
                <ol className="pm-qr-intro">
                  <li>Print the QR code.</li>
                  <li>Hang it somewhere visible in the room.</li>
                  <li>Staff scan it before moving or updating inventory.</li>
                </ol>
              )}

              {buildings.length === 0 ? (
                <p className="ai-sheet-sub">
                  Add a room first.{' '}
                  <Link href="/locations" className="pm-link">
                    Go to Locations
                  </Link>
                </p>
              ) : (
                <div className="pm-qr-picker-list">
                  {buildings.map((b) => (
                    <div key={b.id} className="pm-qr-picker-group">
                      <div className="pm-qr-picker-building">{b.name}</div>
                      {b.rooms.map((r) => (
                        <button
                          key={r.id}
                          type="button"
                          className="pm-qr-picker-room"
                          onClick={() => pickRoom(r)}
                        >
                          <span>{r.name}</span>
                          <svg
                            viewBox="0 0 24 24"
                            width="16"
                            height="16"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <path d="m9 6 6 6-6 6" />
                          </svg>
                        </button>
                      ))}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {room && (
        <RoomQrCard
          roomId={room.id}
          roomName={room.name}
          open={true}
          onClose={() => setRoom(null)}
        />
      )}

      {batchOpen && <RoomQrBatch rooms={allRooms} onClose={() => setBatchOpen(false)} />}
    </>
  );
}
