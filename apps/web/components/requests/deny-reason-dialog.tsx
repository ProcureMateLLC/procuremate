'use client';

import { useEffect, useRef, useState } from 'react';
import type { HubRunRequestLine } from '@/lib/requests/hub-run';

/**
 * Deny costs a reason (PM-346).
 *
 * Approving is one click; denying is not. The asymmetry is the point: a bare "no"
 * tells someone they aren't getting what they need and nothing else, so they go
 * straight back to WhatsApp to ask why — and once they're there, we've lost the
 * whole thing. The reason travels back to them and onto the timeline.
 *
 * The chips are the four honest reasons a hub says no. They fill the box rather
 * than submitting on their own, so what gets sent is always something a person
 * chose to say, and can still edit.
 */
const QUICK_REASONS = [
  'Out of stock here',
  'We need it at the hub',
  "That's more than you need",
  "It's on order",
] as const;

export function DenyReasonDialog({
  line,
  onCancel,
  onConfirm,
}: {
  line: HubRunRequestLine;
  onCancel: () => void;
  onConfirm: (reason: string) => Promise<void> | void;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    textarea.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onCancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onCancel, busy]);

  const ready = reason.trim().length > 0;

  async function confirm() {
    if (!ready || busy) return;
    setBusy(true);
    try {
      await onConfirm(reason.trim());
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="req-scrim" role="dialog" aria-modal="true" aria-labelledby="deny-title">
      <div className="req-sheet">
        <h2 id="deny-title" className="req-sheet-title">
          Deny this request?
        </h2>
        <p className="req-sheet-sub">
          {line.requestedBy} asked for{' '}
          <b>
            {line.productName} × {line.requestedQuantity}
          </b>{' '}
          for {line.toRoomName}. Tell them why — they&apos;ll see this.
        </p>

        <div className="req-reasons" role="group" aria-label="Common reasons">
          {QUICK_REASONS.map((r) => (
            <button
              key={r}
              type="button"
              className={`req-chip ${reason.trim() === r ? 'is-on' : ''}`}
              aria-pressed={reason.trim() === r}
              onClick={() => {
                setReason(r);
                textarea.current?.focus();
              }}
            >
              {r}
            </button>
          ))}
        </div>

        <label className="req-sheet-label" htmlFor="deny-reason">
          Reason
        </label>
        <textarea
          id="deny-reason"
          ref={textarea}
          className="req-textarea"
          value={reason}
          rows={3}
          placeholder="Pick one above, or say it in your own words."
          onChange={(e) => setReason(e.target.value)}
        />

        <p className="req-sheet-note">
          Goes to {line.requestedBy} and onto the Timeline with your name.
        </p>

        <div className="req-sheet-actions">
          <button type="button" className="pm-btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="pm-btn req-deny-confirm"
            onClick={() => void confirm()}
            disabled={!ready || busy}
          >
            {busy ? 'Denying…' : 'Deny & send reason'}
          </button>
        </div>
        {/* A dead button with no explanation is its own small dead end. */}
        {!ready && <p className="req-sheet-note is-hint">Say why first — they need to know.</p>}
      </div>
    </div>
  );
}
