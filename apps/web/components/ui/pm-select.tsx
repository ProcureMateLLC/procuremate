'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';

export interface PmSelectOption {
  value: string;
  label: string;
}

/**
 * Branded custom-listbox dropdown (the `.pm-select` style used by the building
 * filter). Replaces native `<select>`s on filter bars so every dropdown reads as
 * the same pill trigger + checked-option menu, instead of off-brand OS chrome.
 *
 * Controlled: the caller owns `value` and navigates/sets state in `onChange`.
 */
export function PmSelect({
  value,
  options,
  onChange,
  ariaLabel,
  glyph,
  disabled = false,
}: {
  value: string;
  options: PmSelectOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  /** Optional leading icon shown inside the trigger. */
  glyph?: ReactNode;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const activeLabel = options.find((o) => o.value === value)?.label ?? options[0]?.label ?? '';

  return (
    <div className="pm-select" ref={ref}>
      <button
        type="button"
        className="pm-select-trigger"
        aria-haspopup="listbox"
        aria-expanded={open && !disabled}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        {glyph && <span className="pm-select-glyph">{glyph}</span>}
        <span className="pm-select-value">{activeLabel}</span>
        <span className="pm-select-chev">
          <ChevronDown />
        </span>
      </button>
      {open && !disabled && (
        <div className="pm-select-menu" role="listbox" aria-label={ariaLabel}>
          {options.map((o) => {
            const isActive = o.value === value;
            return (
              <button
                key={o.value}
                type="button"
                role="option"
                aria-selected={isActive}
                className={`pm-select-option ${isActive ? 'is-active' : ''}`}
                onClick={() => {
                  setOpen(false);
                  if (o.value !== value) onChange(o.value);
                }}
              >
                <span>{o.label}</span>
                {isActive && (
                  <span className="pm-select-check">
                    <CheckIcon />
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ChevronDown() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}
