'use client';
import { useState } from 'react';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { track } from '@/lib/analytics/track';
import { nextSpendDay } from '@/lib/reports/spend-scope';
import type { SpendRequest } from '@/lib/reports/spend-metrics';
import type { SpendExplorerData, SpendOption } from '@/lib/reports/spend-explorer-load';

export function SpendFilters({
  scope,
  options,
  custom,
}: {
  scope: SpendRequest;
  options: SpendExplorerData['options'];
  custom: boolean;
}) {
  const [period, setPeriod] = useState(custom ? 'custom' : '30');
  const choice = (
    name: string,
    label: string,
    value: string,
    items: SpendOption[],
    empty: string,
    emptyValue = '',
  ) => (
    <label>
      {label}
      <Select name={name} aria-label={label} defaultValue={value}>
        <option value={emptyValue}>{empty}</option>
        {value && value !== emptyValue && !items.some((i) => i.value === value) ? (
          <option value={value}>{value}</option>
        ) : null}
        {items.map((i) => (
          <option key={i.value} value={i.value}>
            {i.label}
          </option>
        ))}
      </Select>
    </label>
  );
  return (
    <form
      action="/reports/spend"
      method="get"
      className="pm-home-card rep-spend-filters"
      aria-label="Spend filters"
      onSubmit={() => track('spend_filters_applied', { period, metricVersion: 'spend-metrics-v1' })}
    >
      <label>
        Period
        <Select
          name="period"
          aria-label="Period"
          value={period}
          onChange={(e) => setPeriod(e.target.value)}
        >
          <option value="30">Last 30 days</option>
          <option value="custom">Custom dates</option>
        </Select>
      </label>
      {period === 'custom' ? (
        <>
          <label>
            From
            <Input name="start" type="date" required defaultValue={scope.start} />
          </label>
          <label>
            Through
            <Input name="end" type="date" required defaultValue={nextSpendDay(scope.end, -1)} />
          </label>
        </>
      ) : null}
      {choice(
        'product',
        'Exact product',
        scope.filters.productIds?.[0] ?? '',
        options.products,
        'All products, including unallocated',
      )}
      {choice(
        'supplier',
        'Supplier',
        scope.filters.supplier ?? '',
        options.suppliers,
        'All suppliers',
      )}
      {choice(
        'buyer',
        'Buyer',
        scope.filters.buyerId ?? scope.filters.buyerScope,
        [{ value: 'team', label: 'Team / buyer unknown' }, ...options.buyers],
        'Everyone',
        'all',
      )}
      <details className="rep-spend-more">
        <summary>More filters</summary>
        <div className="rep-spend-filter-grid">
          <label>
            Timezone
            <Input name="timezone" defaultValue={scope.timezone} required />
          </label>
          <label>
            Amount basis
            <Select name="basis" aria-label="Amount basis" defaultValue={scope.amountBasis}>
              <option value="gross">Gross purchase amount</option>
              <option value="merchandise_net">Merchandise net</option>
            </Select>
          </label>
          <label>
            Category
            <Input name="category" defaultValue={scope.filters.category ?? ''} />
          </label>
          <label>
            Currency
            <Input
              name="currency"
              defaultValue={scope.filters.currency ?? ''}
              maxLength={3}
              placeholder="All currencies"
            />
          </label>
          <input type="hidden" name="room" value={scope.filters.roomIds?.[0] ?? ''} />
          <input type="hidden" name="building" value={scope.filters.buildingIds?.[0] ?? ''} />
          {scope.filters.roomIds || scope.filters.buildingIds ? (
            <p>
              Location scope from your selected report is preserved. Clear filters to return to the
              whole workspace.
            </p>
          ) : null}
        </div>
      </details>
      <div className="purchase-review-actions">
        <button className="pm-btn is-primary" type="submit">
          Apply filters
        </button>
        <a className="pm-btn" href="/reports/spend">
          Clear filters
        </a>
      </div>
    </form>
  );
}
