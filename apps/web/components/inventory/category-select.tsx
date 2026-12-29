'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';
import {
  CATEGORIES,
  CategoryIcon,
  categoryKeyFor,
  categoryLabel,
} from '@/components/inventory/category-icon';

/**
 * Per-row inline category picker for the inventory list. Renders the item's
 * category as a small chip-button; opening it offers the six canonical
 * categories (each with its icon) plus a "Custom…" free-text entry, and commits
 * the choice without leaving the list.
 *
 * `ids` carries one item id for a single-stock row, or every member id for an
 * aggregate (same product across rooms) so one pick recategorizes them all —
 * single id → PATCH /api/inventory/[id]; many → the bulk set_category action.
 *
 * Like the quick-adjust buttons and LocationSelect, every interaction swallows
 * the click so the surrounding row `<Link>` / expander doesn't fire.
 */
export function CategorySelect({
  ids,
  value,
  displayName,
  customCategories = [],
}: {
  ids: string[];
  value: string | null;
  displayName: string;
  /** Custom categories already in use across the list, offered for reuse below
   *  the six canonical ones so a coined category ("Drinks") comes back instead of
   *  being retyped every time. */
  customCategories?: string[];
}) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [custom, setCustom] = useState('');
  // Flip the menu above the chip when the row sits near the bottom of the
  // viewport, so a last-row picker (e.g. Toothpaste at the screen edge) doesn't
  // open its options below the fold where they can't be reached.
  const [flipUp, setFlipUp] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const [, startTransition] = useTransition();

  const label = categoryLabel(value);
  const iconKey = categoryKeyFor(value, displayName);
  // Match against the canonical key form so "Food" and "food" both read as set.
  const currentKey = (value ?? '').toLowerCase();

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
        setAdding(false);
        setCustom('');
      }
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  const stop = (e: React.SyntheticEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  async function assign(category: string | null, e: React.SyntheticEvent) {
    stop(e);
    if (busy) return;
    if ((category ?? '').toLowerCase() === currentKey && category != null) {
      setOpen(false);
      return;
    }
    setBusy(true);
    // One item patches directly; several share the bulk set_category action so
    // recategorizing a whole product (all its rooms) is a single request.
    const req =
      ids.length === 1
        ? fetch(`/api/inventory/${ids[0]}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ category }),
          })
        : fetch('/api/inventory/bulk', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'set_category', ids, category }),
          });
    const res = await req;
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      error?: { message: string };
    } | null;
    setBusy(false);
    if (!res.ok || !body?.ok) {
      toast.error(body?.error?.message ?? 'Could not set category');
      return;
    }
    setOpen(false);
    setAdding(false);
    setCustom('');
    startTransition(() => router.refresh());
  }

  const triggerClass = value ? 'inv-cat-chip is-set' : 'inv-cat-chip is-empty';

  return (
    <div ref={ref} style={{ position: 'relative', display: 'inline-flex' }} onClick={stop}>
      <button
        type="button"
        className={triggerClass}
        onClick={(e) => {
          stop(e);
          // Measure the chip before the menu renders: if there's little room
          // below but more above, open upward (matches the 300px menu max-height).
          if (!open && ref.current) {
            const rect = ref.current.getBoundingClientRect();
            const spaceBelow = window.innerHeight - rect.bottom;
            setFlipUp(spaceBelow < 300 && rect.top > spaceBelow);
          }
          setOpen((o) => !o);
        }}
        disabled={busy}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={value ? `Category: ${label}. Change` : 'Set category'}
      >
        {value ? <CategoryIcon id={iconKey} size={13} /> : <PlusSm />}
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {label ?? 'Set category'}
        </span>
      </button>
      {open && (
        <div
          className="inv-loc-menu"
          role="listbox"
          onClick={stop}
          style={{
            minWidth: 190,
            ...(flipUp ? { top: 'auto', bottom: 'calc(100% + 4px)' } : null),
          }}
        >
          {CATEGORIES.map((c) => (
            <button
              key={c.id}
              type="button"
              role="option"
              aria-selected={c.id === currentKey}
              className={c.id === currentKey ? 'inv-loc-menu-item is-current' : 'inv-loc-menu-item'}
              onClick={(e) => void assign(c.id, e)}
            >
              <CategoryIcon id={c.id} size={15} />
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {c.label}
              </span>
              {c.id === currentKey && <CheckSm />}
            </button>
          ))}
          <div className="inv-loc-menu-sep" />
          {customCategories.map((c) => {
            const key = c.toLowerCase();
            return (
              <button
                key={`custom:${key}`}
                type="button"
                role="option"
                aria-selected={key === currentKey}
                className={
                  key === currentKey ? 'inv-loc-menu-item is-current' : 'inv-loc-menu-item'
                }
                onClick={(e) => void assign(c, e)}
              >
                <CategoryIcon id={categoryKeyFor(c)} size={15} />
                <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {categoryLabel(c) ?? c}
                </span>
                {key === currentKey && <CheckSm />}
              </button>
            );
          })}
          {adding ? (
            <div className="inv-loc-add" onClick={stop}>
              <input
                autoFocus
                className="loc-input"
                style={{ flex: 1 }}
                value={custom}
                placeholder="Custom category"
                maxLength={100}
                onChange={(e) => setCustom(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && custom.trim()) void assign(custom.trim(), e);
                  if (e.key === 'Escape') {
                    setAdding(false);
                    setCustom('');
                  }
                }}
              />
              <button
                type="button"
                className="pm-btn is-primary"
                style={{ padding: '6px 10px', fontSize: 12 }}
                disabled={busy || custom.trim() === ''}
                onClick={(e) => void assign(custom.trim(), e)}
              >
                Set
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="inv-loc-menu-item inv-loc-add-btn"
              onClick={(e) => {
                stop(e);
                setAdding(true);
              }}
            >
              <PlusSm /> Custom…
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function PlusSm() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 256 256"
      fill="currentColor"
      style={{ flexShrink: 0 }}
      aria-hidden
    >
      <path d="M224,128a8,8,0,0,1-8,8H136v80a8,8,0,0,1-16,0V136H40a8,8,0,0,1,0-16h80V40a8,8,0,0,1,16,0v80h80A8,8,0,0,1,224,128Z" />
    </svg>
  );
}

function CheckSm() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 256 256"
      fill="var(--pm-aqua-deep)"
      style={{ flexShrink: 0 }}
      aria-hidden
    >
      <path d="M229.66,77.66l-128,128a8,8,0,0,1-11.32,0l-56-56a8,8,0,0,1,11.32-11.32L96,188.69,218.34,66.34a8,8,0,0,1,11.32,11.32Z" />
    </svg>
  );
}
