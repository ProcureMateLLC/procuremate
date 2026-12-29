'use client';

/**
 * Audit-log filter bar. Replaces the three stacked rows of filter chips
 * (category, location, actor) with a SINGLE clean row of compact dropdowns —
 * matching the sibling Changes tab (`changes-filter-bar.tsx`). Server-driven
 * still: each change pushes a new querystring and the page re-renders from it.
 */

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { FilterSelect } from './filter-select';

interface Current {
  category?: string;
  actor?: string;
  location?: string;
}

export function AuditFilterBar({
  current,
  categories,
  locationOptions,
  distinctActors,
}: {
  current: Current;
  categories: { id: string; label: string }[];
  locationOptions: { id: string; label: string; tier: string }[];
  distinctActors: string[];
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  function navigate(patch: Partial<Current>): void {
    const next = { ...current, ...patch };
    const sp = new URLSearchParams();
    sp.set('tab', 'audit');
    if (next.category) sp.set('category', next.category);
    if (next.actor) sp.set('actor', next.actor);
    if (next.location) sp.set('location', next.location);
    startTransition(() => router.push(`/timeline?${sp.toString()}`));
  }

  const hasFilter =
    Boolean(current.category) || Boolean(current.actor) || Boolean(current.location);

  return (
    <div
      className="hist-filterbar"
      data-pending={pending ? '' : undefined}
      style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, marginBottom: 14 }}
    >
      <FilterSelect
        label="Category"
        value={current.category ?? ''}
        onChange={(v) => navigate({ category: v })}
        options={[{ id: '', label: 'All categories' }, ...categories]}
      />
      {locationOptions.length > 0 && (
        <FilterSelect
          label="Location"
          value={current.location ?? ''}
          onChange={(v) => navigate({ location: v })}
          options={[
            { id: '', label: 'Any location' },
            ...locationOptions.map((l) => ({ id: l.id, label: `${l.label} · ${l.tier}` })),
          ]}
        />
      )}
      {distinctActors.length > 0 && (
        <FilterSelect
          label="Person"
          value={current.actor ?? ''}
          onChange={(v) => navigate({ actor: v })}
          options={[
            { id: '', label: 'Any person' },
            ...distinctActors.map((a) => ({ id: a, label: a })),
          ]}
        />
      )}

      {hasFilter && (
        <button
          type="button"
          className="pm-btn"
          onClick={() => startTransition(() => router.push('/timeline?tab=audit'))}
        >
          Clear
        </button>
      )}
    </div>
  );
}
