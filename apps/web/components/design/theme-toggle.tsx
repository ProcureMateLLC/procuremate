'use client';

import { useState, useSyncExternalStore } from 'react';

type Theme = 'light' | 'mid' | 'dark';

const THEMES: { value: Theme; label: string; icon: React.ReactNode }[] = [
  { value: 'light', label: 'Light', icon: <SunIcon /> },
  { value: 'mid', label: 'Mid', icon: <HalfIcon /> },
  { value: 'dark', label: 'Dark', icon: <MoonIcon /> },
];

/**
 * Three-way theme switch in the sidebar. Writes `data-theme` on <html> and
 * persists to localStorage('pm-theme'); the inline script in the root layout
 * replays the choice before first paint so there's no flash. Light is the
 * default (no attribute).
 */
const emptySubscribe = () => () => {
  /* the snapshot never changes; nothing to unsubscribe */
};

/** data-theme is stamped by the root layout's inline script before hydration. */
function readDomTheme(): Theme {
  const current = document.documentElement.getAttribute('data-theme');
  return current === 'mid' || current === 'dark' ? current : 'light';
}

export function ThemeToggle() {
  // Server snapshot says light; after hydration the client snapshot reads the
  // attribute the pre-paint script stamped. No mount effect, no setState in an
  // effect - the attribute itself is the store.
  const domTheme = useSyncExternalStore(emptySubscribe, readDomTheme, () => 'light');
  const [override, setOverride] = useState<Theme | null>(null);
  const theme = override ?? domTheme;

  const apply = (next: Theme) => {
    setOverride(next);
    const root = document.documentElement;
    if (next === 'light') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', next);
    try {
      localStorage.setItem('pm-theme', next);
    } catch {
      // Private mode / storage disabled — the choice just won't persist.
    }
  };

  return (
    <div className="pm-theme-toggle" role="group" aria-label="Color theme">
      {THEMES.map((t) => (
        <button
          key={t.value}
          type="button"
          className={`pm-theme-btn ${theme === t.value ? 'is-active' : ''}`}
          aria-pressed={theme === t.value}
          title={`${t.label} theme`}
          onClick={() => apply(t.value)}
        >
          {t.icon}
          <span className="pm-theme-lbl">{t.label}</span>
        </button>
      ))}
    </div>
  );
}

function SunIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path
        strokeLinecap="round"
        d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"
      />
    </svg>
  );
}

function HalfIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none" />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden="true">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"
      />
    </svg>
  );
}
