'use client';

import { useEffect, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Logo } from '@/components/brand/logo';
import { useToast } from '@/components/ui/toast';
import { Tooltip } from '@/components/ui/tooltip';

/**
 * Admin-only printable QR card for a supply room. Ensures the room's permanent
 * token on open (POST /api/rooms/[id]/qr), renders it as a print-friendly card,
 * and offers regenerate (invalidate a leaked code) / disable controls.
 */
interface RoomQrCardProps {
  roomId: string;
  roomName: string;
  open: boolean;
  onClose: () => void;
}

export function RoomQrCard(props: RoomQrCardProps) {
  return props.open ? <RoomQrContents key={props.roomId} {...props} /> : null;
}

function RoomQrContents({ roomId, roomName, onClose }: RoomQrCardProps) {
  const toast = useToast();
  const [url, setUrl] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [revision, setRevision] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);

  useEffect(() => {
    let active = true;
    void (async () => {
      setBusy(true);
      setUrl(null);
      setRevision(null);
      try {
        const res = await fetch(`/api/rooms/${roomId}/qr`, { method: 'POST' });
        const body = (await res.json().catch(() => null)) as {
          ok?: boolean;
          data?: { url?: string; enabled?: boolean; revision?: string };
          error?: { message?: string };
        } | null;
        if (!res.ok || !body?.ok || !body.data?.url || !body.data.revision) {
          throw new Error(body?.error?.message ?? 'Could not generate the QR code.');
        }
        if (active) {
          setUrl(body.data.url);
          setRevision(body.data.revision);
          // Sync the toggle to the server's real state so reopening the card never
          // shows a stale "Disable" on an already-disabled code (PM-241).
          if (typeof body.data.enabled === 'boolean') setEnabled(body.data.enabled);
        }
      } catch (err) {
        if (active)
          toast.error(err instanceof Error ? err.message : 'Could not generate the QR code.');
      } finally {
        if (active) setBusy(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [roomId, toast, reload]);

  async function patch(action: 'regenerate' | 'disable' | 'enable') {
    if (busy || !revision) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/rooms/${roomId}/qr`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, expectedRevision: revision }),
      });
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        data?: { url?: string; enabled?: boolean; revision?: string };
        error?: { message?: string };
      } | null;
      if (res.status === 409) setReload((value) => value + 1);
      if (!res.ok || !body?.ok || !body.data?.revision)
        throw new Error(body?.error?.message ?? 'Update failed.');
      setRevision(body.data.revision);
      if (body.data.url) setUrl(body.data.url);
      if (typeof body.data.enabled === 'boolean') setEnabled(body.data.enabled);
      if (action === 'regenerate' && body.data?.url) {
        setUrl(body.data.url);
        setEnabled(true);
        toast.success('New QR code generated — reprint to replace the old one.');
      } else {
        setEnabled(action === 'enable');
        toast.success(action === 'enable' ? 'QR uploads enabled.' : 'QR uploads disabled.');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Update failed.');
    } finally {
      setConfirmReplace(false);
      setBusy(false);
    }
  }

  return (
    <div
      className="ai-sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Room QR code"
      onClick={onClose}
    >
      <div className="ai-sheet room-qr-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="ai-sheet-head">
          <div className="room-qr-badge" aria-hidden="true">
            <svg
              viewBox="0 0 24 24"
              width="22"
              height="22"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
            >
              <rect x="3" y="3" width="7" height="7" rx="1" />
              <rect x="14" y="3" width="7" height="7" rx="1" />
              <rect x="3" y="14" width="7" height="7" rx="1" />
              <path d="M14 14h3v3M21 21v.01M17 21h.01M21 17h.01" />
            </svg>
          </div>
          <div>
            <div className="ai-sheet-title">Print QR code</div>
            <div className="ai-sheet-sub">
              Hang this in {roomName}. Staff scan it to add or move inventory.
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
          {url ? (
            <>
              <div className="room-qr-hint">This is what prints</div>
              <div className="room-qr-label">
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
                <div className="room-qr-name">{roomName}</div>
                <div className="room-qr-cap">
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                  >
                    <rect x="6" y="2" width="12" height="20" rx="2" />
                    <path d="M11 18h2" />
                  </svg>
                  Scan with your phone — no login needed.
                </div>
                <hr className="room-qr-tear" />
              </div>
            </>
          ) : (
            <div className="ai-sheet-sub">
              {busy ? (
                'Loading code…'
              ) : (
                <button
                  type="button"
                  className="pm-btn"
                  onClick={() => setReload((value) => value + 1)}
                >
                  Try again
                </button>
              )}
            </div>
          )}
        </div>

        {confirmReplace ? (
          <>
            <p className="ai-sheet-sub" role="alert">
              Replace this code? The printed code stops working. Print and share the new code after
              replacing it.
            </p>
            <div className="room-qr-actions">
              <button
                type="button"
                className="pm-btn"
                disabled={busy || !revision}
                onClick={() => void patch('regenerate')}
              >
                Replace code
              </button>
              <button
                type="button"
                className="pm-btn"
                disabled={busy}
                onClick={() => setConfirmReplace(false)}
              >
                Keep current code
              </button>
            </div>
          </>
        ) : (
          <div className="room-qr-actions">
            <button
              type="button"
              className="pm-btn is-aqua"
              disabled={!url || busy}
              onClick={() => window.print()}
            >
              Print
            </button>
            <button
              type="button"
              className="pm-btn"
              disabled={busy || !revision}
              onClick={() => setConfirmReplace(true)}
            >
              Regenerate
            </button>
            <button
              type="button"
              className="pm-btn"
              disabled={busy || !revision}
              onClick={() => void patch(enabled ? 'disable' : 'enable')}
            >
              {enabled ? 'Disable' : 'Enable'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
