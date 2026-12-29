'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';

interface LocationOption {
  id: string;
  name: string;
}

/**
 * Per-row location quick-select (Location Spec v1 §5.3/§2.4). Renders the
 * item's current location as a pill-button; opening it lets the user reassign
 * the item to any location in one tap, or add a brand-new location inline. Like
 * the quick-adjust buttons, every interaction swallows the click so the parent
 * row `<Link>` doesn't navigate into the detail page.
 */
export function LocationSelect({
  itemId,
  value,
  locations,
}: {
  itemId: string;
  value: string | null;
  locations: LocationOption[];
}) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const [query, setQuery] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  const [, startTransition] = useTransition();

  const current = locations.find((l) => l.id === value) ?? null;
  const label = current?.name ?? 'Unassigned';

  // A search field appears once the list is long enough to be tedious to scan.
  const showSearch = locations.length > 6;
  const q = query.trim().toLowerCase();
  const filtered = q ? locations.filter((l) => l.name.toLowerCase().includes(q)) : locations;

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
        setAdding(false);
        setQuery('');
      }
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  const stop = (e: React.SyntheticEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  async function assign(locationId: string, e: React.SyntheticEvent) {
    stop(e);
    if (busy) return;
    if (locationId === value) {
      setOpen(false);
      return;
    }
    setBusy(true);
    const res = await fetch(`/api/inventory/${itemId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ location_id: locationId }),
    });
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      error?: { message: string };
    } | null;
    setBusy(false);
    if (!res.ok || !body?.ok) {
      toast.error(body?.error?.message ?? 'Could not move item');
      return;
    }
    setOpen(false);
    startTransition(() => router.refresh());
  }

  async function addAndAssign(e: React.SyntheticEvent) {
    stop(e);
    const name = newName.trim();
    if (!name || busy) return;
    setBusy(true);
    const cRes = await fetch('/api/locations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    const cBody = (await cRes.json().catch(() => null)) as {
      ok?: boolean;
      data?: { id: string };
      error?: { message: string };
    } | null;
    if (!cRes.ok || !cBody?.ok || !cBody.data) {
      setBusy(false);
      toast.error(cBody?.error?.message ?? 'Could not add location');
      return;
    }
    const newId = cBody.data.id;
    const pRes = await fetch(`/api/inventory/${itemId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ location_id: newId }),
    });
    const pBody = (await pRes.json().catch(() => null)) as { ok?: boolean } | null;
    setBusy(false);
    if (!pRes.ok || !pBody?.ok) {
      toast.error('Location added, but could not move the item to it');
      return;
    }
    toast.success(`Added "${name}"`);
    setAdding(false);
    setNewName('');
    setOpen(false);
    startTransition(() => router.refresh());
  }

  return (
    <div ref={ref} style={{ position: 'relative' }} onClick={stop}>
      <button
        type="button"
        className="inv-loc-pill inv-loc-trigger"
        onClick={(e) => {
          stop(e);
          setOpen((o) => !o);
        }}
        disabled={busy}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <PinSm />
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>
        <Caret />
      </button>
      {open && (
        <div className="inv-loc-menu" role="listbox" onClick={stop}>
          {showSearch && (
            <div className="inv-loc-search">
              <SearchSm />
              <input
                autoFocus
                className="inv-loc-search-input"
                value={query}
                placeholder="Search locations…"
                aria-label="Search locations"
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    if (query) setQuery('');
                    else setOpen(false);
                  }
                }}
              />
            </div>
          )}
          {filtered.map((l) => (
            <button
              key={l.id}
              type="button"
              role="option"
              aria-selected={l.id === value}
              className={l.id === value ? 'inv-loc-menu-item is-current' : 'inv-loc-menu-item'}
              onClick={(e) => void assign(l.id, e)}
            >
              <PinSm />
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {l.name}
              </span>
              {l.id === value && <CheckSm />}
            </button>
          ))}
          {filtered.length === 0 && (
            <div className="inv-loc-search-empty">No locations match “{query}”.</div>
          )}
          <div className="inv-loc-menu-sep" />
          {adding ? (
            <div className="inv-loc-add" onClick={stop}>
              <input
                autoFocus
                className="loc-input"
                style={{ flex: 1 }}
                value={newName}
                placeholder="New location name"
                maxLength={120}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void addAndAssign(e);
                  if (e.key === 'Escape') {
                    setAdding(false);
                    setNewName('');
                  }
                }}
              />
              <button
                type="button"
                className="pm-btn is-primary"
                style={{ padding: '6px 10px', fontSize: 12 }}
                disabled={busy || newName.trim() === ''}
                onClick={(e) => void addAndAssign(e)}
              >
                Add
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
              <PlusSm /> Add new location
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function PinSm() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 256 256"
      fill="currentColor"
      style={{ flexShrink: 0 }}
      aria-hidden
    >
      <path d="M128,16a88.1,88.1,0,0,0-88,88c0,75.3,80,132.17,83.41,134.55a8,8,0,0,0,9.18,0C136,236.17,216,179.3,216,104A88.1,88.1,0,0,0,128,16Zm0,56a32,32,0,1,1-32,32A32,32,0,0,1,128,72Z" />
    </svg>
  );
}

export function Caret() {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 256 256"
      fill="currentColor"
      style={{ flexShrink: 0, marginLeft: 'auto' }}
      aria-hidden
    >
      <path d="M213.66,101.66l-80,80a8,8,0,0,1-11.32,0l-80-80A8,8,0,0,1,53.66,90.34L128,164.69l74.34-74.35a8,8,0,0,1,11.32,11.32Z" />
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

function SearchSm() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 256 256"
      fill="currentColor"
      style={{ flexShrink: 0, color: 'var(--pm-ink-3)' }}
      aria-hidden
    >
      <path d="M229.66,218.34l-50.07-50.06a88.11,88.11,0,1,0-11.31,11.31l50.06,50.07a8,8,0,0,0,11.32-11.32ZM40,112a72,72,0,1,1,72,72A72.08,72.08,0,0,1,40,112Z" />
    </svg>
  );
}
