'use client';

import { useEffect, useState } from 'react';

interface Location {
  id: string;
  name: string;
}

/**
 * Required location selector for the add-item and scan flows (Location Spec v1
 * §7). Loads the facility's locations from /api/locations and renders them as
 * tap-to-select chips. Auto-selects when there is exactly one location so the
 * single-location case stays one tap. The parent gates "save" on a non-null
 * value, making location a required field on every create path.
 */
export function LocationPicker({
  value,
  onChange,
  label = 'Which location?',
  tone = 'light',
}: {
  value: string | null;
  onChange: (id: string) => void;
  label?: string;
  /** "dark" recolors the label/hint for use on dark surfaces (e.g. scan modal). */
  tone?: 'light' | 'dark';
}) {
  const [locations, setLocations] = useState<Location[] | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await fetch('/api/locations');
        const body = await res.json().catch(() => null);
        if (!active) return;
        const list: Location[] = res.ok ? (body?.data ?? []) : [];
        setLocations(list);
        // One location → pick it automatically.
        if (list.length === 1 && list[0] && value == null) onChange(list[0].id);
      } catch {
        if (active) setError(true);
      }
    })();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const dark = tone === 'dark';
  return (
    <div className="ai-loc">
      <div className="ai-loc-label" style={dark ? { color: 'rgba(255,255,255,.9)' } : undefined}>
        <PinSm /> {label}
      </div>
      {locations === null ? (
        <div className="ai-loc-hint" style={dark ? { color: 'rgba(255,255,255,.6)' } : undefined}>
          Loading locations…
        </div>
      ) : error || locations.length === 0 ? (
        <div className="ai-loc-hint" style={dark ? { color: 'rgba(255,255,255,.6)' } : undefined}>
          No locations found. Add one in onboarding before adding items.
        </div>
      ) : (
        <div className="ai-loc-chips">
          {locations.map((loc) => (
            <button
              key={loc.id}
              type="button"
              className={value === loc.id ? 'ai-loc-chip is-on' : 'ai-loc-chip'}
              onClick={() => onChange(loc.id)}
            >
              {loc.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function PinSm() {
  return (
    <svg width="12" height="12" viewBox="0 0 256 256" fill="currentColor" aria-hidden>
      <path d="M128,16a88.1,88.1,0,0,0-88,88c0,75.3,80,132.17,83.41,134.55a8,8,0,0,0,9.18,0C136,236.17,216,179.3,216,104A88.1,88.1,0,0,0,128,16Zm0,56a32,32,0,1,1-32,32A32,32,0,0,1,128,72Z" />
    </svg>
  );
}
