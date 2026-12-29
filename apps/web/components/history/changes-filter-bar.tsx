'use client';

/**
 * Changes-tab filter bar. Replaces the old four stacked rows of filter chips
 * (sources, actions, range, rooms) with a SINGLE clean row: a search box plus
 * compact dropdowns that navigate instantly on change. Server-driven still —
 * each change pushes a new querystring and the page re-renders from it.
 */

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { FilterSelect } from './filter-select';

interface Current {
  source?: string;
  range: string;
  action: string;
  item: string;
  location: string;
  person: string;
}

const ACTION_OPTIONS = [
  { id: 'all', label: 'All changes' },
  { id: 'in', label: 'Added' },
  { id: 'out', label: 'Removed' },
  // Transfers are room-to-room moves — a Change category, not a Source (PM-155).
  { id: 'transfer', label: 'Transfer' },
];

const RANGE_OPTIONS = [
  { id: 'all', label: 'All time' },
  { id: '7', label: 'Last 7 days' },
  { id: '30', label: 'Last 30 days' },
  { id: '90', label: 'Last 90 days' },
];

export function ChangesFilterBar({
  current,
  sources,
  rooms,
  people = [],
}: {
  current: Current;
  /** Sources actually present in the data, pre-labelled by the server. */
  sources: { id: string; label: string }[];
  rooms: { id: string; name: string }[];
  /** The org roster, for the "who" filter. Omitted/empty hides the dropdown. */
  people?: { id: string; name: string }[];
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [item, setItem] = useState(current.item);

  function navigate(patch: Partial<Current>): void {
    const next = { ...current, ...patch };
    const sp = new URLSearchParams();
    if (next.source) sp.set('source', next.source);
    if (next.range && next.range !== 'all') sp.set('range', next.range);
    if (next.action && next.action !== 'all') sp.set('action', next.action);
    if (next.item.trim()) sp.set('item', next.item.trim());
    if (next.location) sp.set('location', next.location);
    if (next.person) sp.set('person', next.person);
    const qs = sp.toString();
    startTransition(() => router.push(qs ? `/timeline?${qs}` : '/timeline'));
  }

  const hasFilter =
    Boolean(current.source) ||
    current.range !== 'all' ||
    current.action !== 'all' ||
    current.item.trim() !== '' ||
    Boolean(current.location) ||
    Boolean(current.person);

  return (
    <div
      className="hist-filterbar"
      data-pending={pending ? '' : undefined}
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 10,
        marginBottom: 14,
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          navigate({ item });
        }}
        style={{ display: 'flex', alignItems: 'center', gap: 8 }}
      >
        <input
          type="text"
          name="item"
          value={item}
          onChange={(e) => setItem(e.target.value)}
          placeholder="Search by item…"
          className="pm-search-q"
          style={{
            maxWidth: 220,
            border: '1px solid var(--pm-line)',
            borderRadius: 999,
            padding: '8px 14px',
            background: 'var(--pm-elev)',
          }}
        />
      </form>

      <FilterSelect
        label="Source"
        value={current.source ?? ''}
        onChange={(v) => navigate({ source: v })}
        options={[{ id: '', label: 'All sources' }, ...sources]}
      />
      <FilterSelect
        label="Change"
        value={current.action}
        onChange={(v) => navigate({ action: v })}
        options={ACTION_OPTIONS}
      />
      <FilterSelect
        label="Range"
        value={current.range}
        onChange={(v) => navigate({ range: v })}
        options={RANGE_OPTIONS}
      />
      {rooms.length > 0 && (
        <FilterSelect
          label="Room"
          value={current.location}
          onChange={(v) => navigate({ location: v })}
          options={[
            { id: '', label: 'All rooms' },
            ...rooms.map((r) => ({ id: r.id, label: r.name })),
          ]}
        />
      )}
      {people.length > 0 && (
        <FilterSelect
          label="Person"
          value={current.person}
          onChange={(v) => navigate({ person: v })}
          options={[
            { id: '', label: 'All people' },
            ...people.map((p) => ({ id: p.id, label: p.name })),
          ]}
        />
      )}

      {hasFilter && (
        <button
          type="button"
          className="pm-btn"
          onClick={() => {
            setItem('');
            startTransition(() => router.push('/timeline'));
          }}
        >
          Clear
        </button>
      )}
    </div>
  );
}
