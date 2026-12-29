'use client';
import { useMounted } from '@/components/shared/use-mounted';
import { updateRestockQuery } from '@/lib/buy/restock-query';

import { PmSelect } from '@/components/ui/pm-select';
import type { ShopFilter } from '@/lib/buy/shop-filter';

export type { ShopFilter };

export type FilterCounts = Record<ShopFilter, number>;

// Settled words (PM-430): "To restock" is the engine's buy set — the same
// number the Shop tab badge and Home publish — and "Out of stock" is its
// empty-room subset. No urgency-derived counts on this row.
const FILTERS: { value: ShopFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'critical', label: 'Out of stock' },
  { value: 'reorder', label: 'To restock' },
  // Not urgency facets — these swap the feed for a different set of cards.
  // "Buy again" is the most common real-world purchase and needed no engine;
  // "Deals" is the only surface that is deliberately NOT a to-do list.
  { value: 'again', label: 'Buy again' },
  { value: 'deals', label: 'Deals' },
];

export function RestockFilter({
  counts,
  active = 'reorder',
}: {
  counts: FilterCounts;
  active?: ShopFilter;
}) {
  const mounted = useMounted();

  const go = (value: ShopFilter) => {
    updateRestockQuery('filter', value);
  };

  // The shared filter-bar dropdown, so this reads like Inventory's category and
  // sort pickers instead of the operating system's own menu.
  return (
    <PmSelect
      ariaLabel="Show items"
      value={active}
      disabled={!mounted}
      onChange={(value) => go(value as ShopFilter)}
      options={FILTERS.map((filter) => ({
        value: filter.value,
        label:
          counts[filter.value] > 0 ? `${filter.label} (${counts[filter.value]})` : filter.label,
      }))}
    />
  );
}
