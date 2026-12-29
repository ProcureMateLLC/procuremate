import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { SegmentedFeed } from '../segmented-feed';
import { DISCOVERY_VERSION, type DiscoverySnapshot } from '@/lib/buy/segmented-feed';
const track = vi.hoisted(() => vi.fn());
vi.mock('@/lib/analytics/track', () => ({ track }));
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const item = (n: number) => ({
  productId: id(n),
  displayName: 'Exact variant ' + n,
  category: null,
  inventoryItemId: null,
  label: 'Curated complement',
  explanation: 'An approved complement, not a replacement.',
  evidenceHref: null,
  confirmedPurchaseId: null,
});
const snapshot = (): DiscoverySnapshot => ({
  organizationId: id(1),
  snapshotId: id(2),
  checkedAt: '2026-10-26T10:00:00Z',
  rankingVersion: DISCOVERY_VERSION,
  unavailable: [],
  sections: [
    {
      id: 'related',
      version: 'related-1',
      expiresAt: '2026-10-26T10:05:00Z',
      items: Array.from({ length: 8 }, (_, i) => item(i + 10)),
    },
    {
      id: 'team',
      version: 'team-1',
      expiresAt: '2026-10-26T10:05:00Z',
      items: [
        {
          ...item(30),
          label: 'Verified team procurement',
          explanation: 'Your team bought these products together in 3 of 5 purchases.',
          evidenceHref: '/reports/spend?product=' + id(30),
          confirmedPurchaseId: id(99),
        },
      ],
    },
  ],
});
const search = vi.fn(),
  refresh = vi.fn();
const props = {
  organizationId: id(1),
  query: '',
  excludedProductIds: [],
  hiddenProductIds: [],
  canSearchStores: true,
  onSearch: search,
  onRefresh: refresh,
};
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-26T10:00:00Z'));
});
afterEach(() => vi.useRealTimers());
describe('accessible frozen discovery presentation', () => {
  it('keeps section order, paginates without IO and retains button focus', () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    render(<SegmentedFeed {...props} snapshot={snapshot()} />);
    expect(screen.getAllByRole('heading', { level: 2 }).map((x) => x.textContent)).toEqual([
      'Related products',
      'Bought together by your team',
    ]);
    expect(screen.getAllByRole('article')).toHaveLength(7);
    const more = screen.getByRole('button', { name: 'Load more related products' });
    more.focus();
    fireEvent.click(more);
    expect(screen.getAllByRole('article')).toHaveLength(9);
    expect(more).toHaveFocus();
    expect(more).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(more);
    expect(track).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    expect(track).toHaveBeenCalledWith('discovery_more_loaded', {
      section: 'related',
      ranking_version: DISCOVERY_VERSION,
    });
  });
  it('respects query/exclusions/hide and reports only minimal confirmed evidence telemetry', () => {
    render(<SegmentedFeed {...props} query="variant 3" snapshot={snapshot()} />);
    expect(screen.getAllByRole('article')).toHaveLength(1);
    fireEvent.click(screen.getByRole('link', { name: 'View team purchase history' }));
    expect(track).toHaveBeenCalledWith('discovery_evidence_opened', {
      product_id: id(30),
      section: 'team',
      ranking_version: DISCOVERY_VERSION,
      confirmed_purchase_id: id(99),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Hide suggestion for now' }));
    expect(screen.queryByRole('article')).toBeNull();
  });
  it('clears only expired/withdrawn sections and preserves the other section', async () => {
    const first = snapshot();
    first.sections[0]!.expiresAt = '2026-10-26T10:00:01Z';
    const view = render(<SegmentedFeed {...props} snapshot={first} />);
    await act(() => vi.advanceTimersByTime(1500));
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent('need refreshing');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh related products' }));
    expect(refresh).toHaveBeenCalledOnce();
    view.rerender(
      <SegmentedFeed {...props} snapshot={{ ...first, sections: [first.sections[1]!] }} />,
    );
    expect(screen.queryByRole('heading', { name: 'Related products' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Bought together by your team' })).toBeVisible();
  });
  it('searches only on an explicit operator action and keeps staff out of metered search', () => {
    const view = render(<SegmentedFeed {...props} snapshot={snapshot()} />);
    fireEvent.click(
      within(screen.getByRole('article', { name: 'Exact variant 10' })).getByRole('button', {
        name: 'Search stores for Exact variant 10',
      }),
    );
    expect(search).toHaveBeenCalledWith(item(10));
    view.rerender(<SegmentedFeed {...props} canSearchStores={false} snapshot={snapshot()} />);
    expect(screen.queryByRole('button', { name: 'Search stores for Exact variant 10' })).toBeNull();
  });
  it('omits a sparse or wrong-tenant snapshot', () => {
    const view = render(<SegmentedFeed {...props} snapshot={{ ...snapshot(), sections: [] }} />);
    expect(screen.queryByRole('heading')).toBeNull();
    view.rerender(<SegmentedFeed {...props} organizationId={id(90)} snapshot={snapshot()} />);
    expect(screen.queryByRole('heading')).toBeNull();
  });
});
