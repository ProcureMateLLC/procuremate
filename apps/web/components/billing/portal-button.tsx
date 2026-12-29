'use client';

import { useState, type CSSProperties } from 'react';

type ApiResult<T> = { ok: true; data: T } | { ok: false; error: { message: string } };

/**
 * "Open the Stripe Customer Portal" — the ONE way an admin updates a card,
 * views invoices, or cancels, from any surface (Settings → Billing, the paywall).
 * POSTs /api/stripe/portal and follows the returned URL; a failure is shown
 * inline (never a silent no-op button). Styling is caller-supplied so it fits
 * both the app shell (`pm-btn`) and the navy paywall.
 */
export function PortalButton({
  label,
  busyLabel = 'Opening…',
  className,
  style,
  errorStyle,
}: {
  label: string;
  busyLabel?: string;
  className?: string;
  style?: CSSProperties;
  errorStyle?: CSSProperties;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function open() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/stripe/portal', { method: 'POST' });
      const body = (await res.json().catch(() => null)) as ApiResult<{ url: string }> | null;
      if (!res.ok || !body || !body.ok || !body.data.url) {
        setError(body && !body.ok ? body.error.message : 'Could not open Stripe portal.');
        setBusy(false);
        return;
      }
      window.location.href = body.data.url;
    } catch {
      setError('Couldn’t reach Stripe — check your connection and try again.');
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className={className}
        style={style}
        disabled={busy}
        onClick={() => void open()}
      >
        {busy ? busyLabel : label}
      </button>
      {error && (
        <div role="alert" style={{ color: 'var(--pm-err)', fontSize: 13, ...errorStyle }}>
          {error}
        </div>
      )}
    </>
  );
}
