'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Triggers a Buy Agent v0 research run (POST /api/buy/research), then refreshes the
 * page so newly-written recommendations render. Used by the empty state and the
 * Buy topbar. Owner/manager only on the server; staff get a 403 surfaced here.
 */
export function FindSavingsButton({ label = 'Find savings' }: { label?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch('/api/buy/research', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ webSearch: true }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        data?: { created?: number; researched?: number; message?: string };
        error?: { message?: string };
      };
      if (!res.ok) {
        // respond.ts fail() shape is { ok:false, error:{ message, code } }
        setMsg(body.error?.message ?? 'Could not run price research');
        return;
      }
      // Success: refresh so the "scanned …" label reflects this run. The
      // scanned-time label is the feedback — no inline result message.
      router.refresh();
    } catch {
      setMsg('Network error — please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ position: 'relative', display: 'inline-flex' }}>
      <button className="pm-btn is-primary" onClick={() => void run()} disabled={busy}>
        {busy ? 'Searching live prices…' : label}
      </button>
      {/* Out of flow so the button never shifts when the status appears. */}
      {msg && (
        <span
          style={{
            position: 'absolute',
            top: 'calc(100% + 6px)',
            right: 0,
            whiteSpace: 'nowrap',
            fontSize: 13,
            color: 'var(--pm-ink-2)',
          }}
        >
          {msg}
        </span>
      )}
    </div>
  );
}
