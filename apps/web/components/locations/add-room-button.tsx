'use client';

/**
 * Add room — deliberately tiny (airbnb-aqua redesign §5): name it, done. Same
 * endpoint + payload as the old LocationsManager's add flow (POST
 * /api/locations { name, building_id? }).
 *
 * Single-building orgs: the room lands in the building the grid is scoped to (or
 * the org default when unscoped). Multi-building orgs additionally get a Building
 * picker so the room can be filed under any building at creation, defaulting to
 * the one currently in view.
 */

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';
import { toTitleCase } from '@/lib/text/title-case';

export function AddRoomButton({
  buildingId,
  buildings = [],
  label = '＋ Add room',
  triggerClassName = 'pm-btn is-primary',
}: {
  buildingId: string | null;
  buildings?: { id: string; name: string }[];
  /** Trigger label — override for a compact per-building button. */
  label?: string;
  /** Trigger button classes — defaults to the primary top-bar style. */
  triggerClassName?: string;
}) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only worth choosing when there's more than one building to choose between.
  const multiBuilding = buildings.length > 1;
  const [buildingChoice, setBuildingChoice] = useState('');

  // Default the picker to the building in view each time the sheet opens —
  // adjusted during render (the documented pattern) instead of a setState in
  // the effect below (react-hooks/set-state-in-effect).
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) setBuildingChoice(buildingId ?? buildings[0]?.id ?? '');
  }

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  async function save() {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    // Multi-building orgs file the room under the picked building; single-building
    // orgs keep the prior behavior (scoped building, or org default when unscoped).
    const targetBuilding = multiBuilding ? buildingChoice || null : buildingId;
    try {
      const res = await fetch('/api/locations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: trimmed,
          ...(targetBuilding ? { building_id: targetBuilding } : {}),
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: { message: string } } | null;
        setError(body?.error?.message ?? 'Something went wrong. Please try again.');
        return;
      }
      // The server stores the name title-cased; show the same in the toast.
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
          aria-label="Add room"
          onClick={() => setOpen(false)}
        >
          <div
            className="ai-sheet"
            style={{ width: 'min(380px, 100%)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="ai-sheet-head" style={{ padding: '18px 22px 14px' }}>
              <div>
                <div className="ai-sheet-title" style={{ fontSize: 20 }}>
                  Add a room
                </div>
                <div className="ai-sheet-sub">Name it — you can add items to it any time.</div>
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
                placeholder="e.g. Supply closet"
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void save();
                }}
              />
              {multiBuilding && (
                <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      color: 'var(--pm-ink-3)',
                      textTransform: 'uppercase',
                      letterSpacing: '.06em',
                    }}
                  >
                    Building
                  </span>
                  <select
                    className="loc-input"
                    value={buildingChoice}
                    disabled={busy}
                    onChange={(e) => setBuildingChoice(e.target.value)}
                  >
                    {buildings.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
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
                  onClick={() => void save()}
                >
                  {busy ? 'Adding…' : 'Add room'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
