'use client';

/** Add a building and its rooms. Buildings are included in every plan. */

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';
import { toTitleCase } from '@/lib/text/title-case';

export function AddBuildingButton({
  label = '＋ Add building',
  triggerClassName = 'pm-btn is-primary',
}: {
  label?: string;
  triggerClassName?: string;
} = {}) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  async function confirm() {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/buildings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: { message: string } } | null;
        setError(body?.error?.message ?? 'Something went wrong. Please try again.');
        return;
      }
      toast.success(`Added "${toTitleCase(trimmed)}"`);
      setName('');
      setOpen(false);
      router.refresh();
    } catch {
      setError('Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" className={triggerClassName} onClick={() => setOpen(true)}>
        {label}
      </button>
      {open && (
        <div
          className="ai-sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Add building"
          onClick={() => setOpen(false)}
        >
          <div
            className="ai-sheet"
            style={{ width: 'min(420px, 100%)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="ai-sheet-head" style={{ padding: '18px 22px 14px' }}>
              <div>
                <div className="ai-sheet-title" style={{ fontSize: 20 }}>
                  Add a building
                </div>
                <div className="ai-sheet-sub">A separate site or location, with its own rooms.</div>
              </div>
            </div>
            <div
              style={{
                padding: '18px 22px 22px',
                display: 'flex',
                flexDirection: 'column',
                gap: 12,
              }}
            >
              <input
                autoFocus
                className="loc-input"
                value={name}
                maxLength={120}
                placeholder="e.g. Warehouse"
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void confirm();
                }}
              />
              {error && <div className="ai-error">{error}</div>}
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="pm-btn"
                  disabled={busy}
                  onClick={() => setOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="pm-btn is-primary"
                  disabled={busy || name.trim() === ''}
                  onClick={() => void confirm()}
                >
                  {busy ? 'Adding…' : 'Add building'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
