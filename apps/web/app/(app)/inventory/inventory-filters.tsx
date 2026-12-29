'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState, useTransition } from 'react';
import { PmSelect } from '@/components/ui/pm-select';
import { INVENTORY_SORTS, DEFAULT_INVENTORY_SORT, type InventorySort } from '@/lib/inventory/sort';

/** Sentinel `?category=` value for the "items with no category set" filter. */
export const UNCATEGORIZED_FILTER = '__uncategorized__';

interface Props {
  initialQuery: string;
  totalCount: number;
  /** Distinct categories present in the inventory, for the category filter. */
  categories: string[];
  /** True when at least one item has no category — enables the "Uncategorized" option. */
  hasUncategorized: boolean;
  /** Currently-applied category filter (`?category=`), '' when unfiltered. */
  activeCategory: string;
  /** Currently-applied sort (`?sort=`). */
  activeSort: InventorySort;
}

/**
 * Search + filter + sort row, matching the inventory mockup. URL is the source
 * of truth (`?q`, `?category`, `?sort`) so the table stays a Server Component.
 * Location filtering is done from the room view, not here.
 */
export function InventoryFilters({
  initialQuery,
  totalCount,
  categories,
  hasUncategorized,
  activeCategory,
  activeSort,
}: Props) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [, startTransition] = useTransition();

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(searchParams.toString());
    if (value === null || value === '') next.delete(key);
    else next.set(key, value);
    const qs = next.toString();
    startTransition(() => {
      router.replace(qs ? `/inventory?${qs}` : '/inventory');
    });
  };

  return (
    <div className="flex flex-wrap items-center gap-2.5">
      <SearchInput
        initialQuery={initialQuery}
        onChange={(v) => setParam('q', v)}
        totalCount={totalCount}
      />
      {(categories.length > 0 || hasUncategorized) && (
        <CategoryFilter
          categories={categories}
          hasUncategorized={hasUncategorized}
          active={activeCategory}
          onChange={(v) => setParam('category', v)}
        />
      )}
      <div className="ml-auto">
        <PmSelect
          value={activeSort}
          options={INVENTORY_SORTS.map((s) => ({ value: s.value, label: s.label }))}
          onChange={(v) => setParam('sort', v === DEFAULT_INVENTORY_SORT ? null : v)}
          ariaLabel="Sort items"
          glyph={<SortIcon />}
        />
      </div>
    </div>
  );
}

function CategoryFilter({
  categories,
  hasUncategorized,
  active,
  onChange,
}: {
  categories: string[];
  hasUncategorized: boolean;
  active: string;
  onChange: (value: string) => void;
}) {
  const options = [
    { value: '', label: 'All categories' },
    ...categories.map((c) => ({ value: c, label: c.charAt(0).toUpperCase() + c.slice(1) })),
    // Uncategorized sits at the bottom as the "needs attention" bucket.
    ...(hasUncategorized ? [{ value: UNCATEGORIZED_FILTER, label: 'Uncategorized' }] : []),
  ];
  return (
    <PmSelect
      value={active}
      options={options}
      onChange={onChange}
      ariaLabel="Filter by category"
      glyph={<FilterIcon />}
    />
  );
}

function FilterIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3 5h18M6 12h12M10 19h4" />
    </svg>
  );
}

function SearchInput({
  initialQuery,
  onChange,
  totalCount,
}: {
  initialQuery: string;
  onChange: (value: string) => void;
  totalCount: number;
}) {
  const [value, setValue] = useState(initialQuery);

  useEffect(() => {
    if (value === initialQuery) return;
    const t = setTimeout(() => onChange(value), 300);
    return () => clearTimeout(t);
  }, [value, initialQuery, onChange]);

  return (
    <label className="flex min-w-[260px] flex-1 items-center gap-2.5 rounded-md border border-[var(--pm-line)] bg-[var(--pm-elev)] px-3.5 py-2">
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        className="text-ink-3"
      >
        <circle cx="11" cy="11" r="7" />
        <path d="m21 21-4.3-4.3" />
      </svg>
      <input
        type="search"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={`Search ${totalCount} items…`}
        className="flex-1 border-none bg-transparent text-[13px] text-ink placeholder:text-ink-3 focus:outline-none"
      />
    </label>
  );
}

function SortIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
    >
      <path d="M3 6h13M3 12h9M3 18h5" />
      <path d="M17 17l4-4-4-4" />
    </svg>
  );
}
