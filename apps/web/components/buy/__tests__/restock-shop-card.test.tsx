import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { RestockShopCard } from '../restock-shop-card';
import type { ShopCardVM } from '@/lib/buy/shop-card-vm';
import type { ReorderByView } from '@/lib/buy-agent/reorder-by';

const refreshMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: refreshMock }),
}));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  refreshMock.mockReset();
  globalThis.fetch = fetchMock as never;
});

const base: ShopCardVM = {
  key: 'k',
  itemId: 'i',
  displayName: 'Nitrile Gloves',
  category: 'ppe',
  urgency: 'high',
  savings: null,
  productUrl: null,
  belowPar: 0,
  recId: null,
  recVendorId: null,
  verdict: null,
  why: null,
  onHand: 5,
  stock: { onHand: 5, needsVerification: false, itemId: 'i' },
  par: 10,
  hasVendors: true,
  storeCount: 3,
  priceMin: 2,
  bestStore: 'ShopA',
  bestVendorId: 'v1',
  bestNeedsVerification: false,
  bestIsLowest: true,
  packSize: 1,
  packPrice: 2,
  reorderBy: null,
};

const reorderBy: ReorderByView = {
  when: 'in 5 days',
  headline: 'Order in 5 days',
  summary: 'About 12 days left. Delivery takes about 5 days.',
  detail:
    'At this pace, your stock lasts about 12 days. Allow 5 days for delivery and 2 extra days as a buffer.',
  rows: [
    { label: 'On hand', value: '24 units' },
    { label: 'Delivery estimate', value: '5 days · assumed' },
  ],
  footnote:
    "This is an estimate. We'll update it when your counts, usage or delivery information changes.",
  nextAction: null,
  orderToday: false,
};

describe('RestockShopCard reorder-by date', () => {
  const renderCard = (vm: ShopCardVM) =>
    render(
      <RestockShopCard
        vm={vm}
        cartQty={0}
        integrated={false}
        onOrder={false}
        onCompare={vi.fn()}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );

  it('says when to order, and shows what the date rests on behind "Why this date?"', () => {
    renderCard({ ...base, reorderBy });
    expect(screen.getByText('Order in 5 days')).toBeInTheDocument();
    expect(
      screen.getByText('About 12 days left. Delivery takes about 5 days.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Why this date?')).toBeInTheDocument();
    expect(screen.getByText('Delivery estimate')).toBeInTheDocument();
    expect(screen.getByText('5 days · assumed')).toBeInTheDocument();
  });

  it('marks a date that has already arrived', () => {
    const { container } = renderCard({
      ...base,
      reorderBy: { ...reorderBy, when: 'today', headline: 'Order today', orderToday: true },
    });
    expect(screen.getByText('Order today')).toBeInTheDocument();
    expect(container.querySelector('.rcard-orderby.is-today')).not.toBeNull();
  });

  it('shows no date when the product has none', () => {
    const { container } = renderCard(base);
    expect(container.querySelector('.rcard-orderby')).toBeNull();
    expect(screen.queryByText('Why this date?')).toBeNull();
  });

  it('shows the date on a card with no seller yet', () => {
    renderCard({ ...base, hasVendors: false, reorderBy });
    expect(screen.getByText('Order in 5 days')).toBeInTheDocument();
  });

  it('keeps "Why this date?" outside the product link', () => {
    // A click that opens the evidence must not also navigate to the store.
    renderCard({ ...base, productUrl: 'https://www.walmart.com/ip/gloves/1', reorderBy });
    const link = screen.getByRole('link', { name: /Nitrile Gloves/ });
    expect(link.contains(screen.getByText('Why this date?'))).toBe(false);
  });
});

describe('RestockShopCard', () => {
  it('shows unknown rather than zero and links to the affected count outside the store link', () => {
    render(
      <RestockShopCard
        vm={{
          ...base,
          productUrl: 'https://example.invalid/item',
          stock: { onHand: null, needsVerification: true, itemId: 'affected' },
        }}
        cartQty={0}
        integrated={false}
        onOrder={false}
        onCompare={vi.fn()}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );
    expect(screen.getByText('Count unknown')).toBeInTheDocument();
    expect(screen.queryByText('0 on hand')).toBeNull();
    const link = screen.getByRole('link', { name: 'Verify count' });
    expect(link).toHaveAttribute('href', '/inventory/affected');
    expect(screen.getByRole('link', { name: /Nitrile Gloves/ }).contains(link)).toBe(false);
  });
  it('gives incoming purchases a direct review path while keeping duplicate-order protection', () => {
    render(
      <RestockShopCard
        vm={base}
        cartQty={0}
        integrated
        onOrder
        onCompare={vi.fn()}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );
    expect(screen.getByRole('link', { name: 'Review incoming' })).toHaveAttribute(
      'href',
      '/buy?tab=receiving',
    );
    expect(screen.queryByRole('button', { name: /Add .* to order/ })).toBeNull();
  });
  it('shows packs and total stock units before adding, and sends the chosen quantity', () => {
    const onQuickAdd = vi.fn();
    render(
      <RestockShopCard
        vm={{ ...base, belowPar: 120, packSize: 75, packPrice: 5.49 }}
        cartQty={0}
        integrated
        onOrder={false}
        onCompare={vi.fn()}
        onQuickAdd={onQuickAdd}
        canDecide
      />,
    );
    expect(screen.getByText('2 packs × 75 = 150 units total')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Quantity for Nitrile Gloves' }), {
      target: { value: '3' },
    });
    expect(screen.getByText('3 packs × 75 = 225 units total')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Add 3 packs .* to order/ }));
    expect(onQuickAdd).toHaveBeenCalledWith(3);
  });
  it('renders the price block and fires compare + quick-add', () => {
    const onCompare = vi.fn();
    const onQuickAdd = vi.fn();
    render(
      <RestockShopCard
        vm={base}
        cartQty={0}
        integrated={false}
        onOrder={false}
        onCompare={onCompare}
        onQuickAdd={onQuickAdd}
        canDecide
      />,
    );
    expect(screen.getByText(/Lowest price found/i)).toBeInTheDocument();
    expect(screen.getAllByText('$2.00')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: /Compare .* stores/i }));
    expect(onCompare).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole('button', { name: /Add .* to order/i }));
    expect(onQuickAdd).toHaveBeenCalledOnce();
  });

  it('shows the in-cart count instead of the add button', () => {
    render(
      <RestockShopCard
        vm={base}
        cartQty={4}
        integrated={false}
        onOrder={false}
        onCompare={vi.fn()}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );
    expect(screen.getByLabelText(/4 in cart/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Add .* to order/i)).not.toBeInTheDocument();
  });

  it.each([
    [1, 35, '✓ 1 pack in order · Review'],
    [2, 35, '✓ 2 packs in order · Review'],
    [1, 1, '✓ 1 unit in order · Review'],
  ])('says %i in the order with the right noun (pack size %i)', (cartQty, packSize, text) => {
    render(
      <RestockShopCard
        vm={{ ...base, packSize, packPrice: 6.3 }}
        cartQty={cartQty}
        integrated={false}
        onOrder={false}
        onCompare={vi.fn()}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );
    expect(screen.getByLabelText(`${cartQty} in cart — review`)).toHaveTextContent(text);
  });

  it('shows "On the way" and hides the add button when an order is in flight', () => {
    render(
      <RestockShopCard
        vm={base}
        cartQty={0}
        integrated={true}
        onOrder={true}
        onCompare={vi.fn()}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );
    expect(screen.getByText(/On the way/i)).toBeInTheDocument();
    // No double-order: the Buy CTA and the add button are both gone.
    expect(screen.queryByText(/Buy in ProcureMate/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Add .* to order/i)).not.toBeInTheDocument();
  });

  it('shows the Buy-in-ProcureMate badge only when integrated (PM-290)', () => {
    const { rerender } = render(
      <RestockShopCard
        vm={base}
        cartQty={0}
        integrated={false}
        onOrder={false}
        onCompare={vi.fn()}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );
    expect(screen.queryByText(/Buy in ProcureMate/i)).not.toBeInTheDocument();

    rerender(
      <RestockShopCard
        vm={base}
        cartQty={0}
        integrated={true}
        onOrder={false}
        onCompare={vi.fn()}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );
    expect(screen.getByText(/Buy in ProcureMate/i)).toBeInTheDocument();
  });

  it('no-vendor card runs price research instead of opening the empty compare modal', async () => {
    // The compare modal can only say "no stores linked" for a vendor-less item,
    // with no way to link one — so "Research prices" must DO something.
    fetchMock.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: { offers: [{ vendor: 'ShopA' }] } }),
    });
    const onCompare = vi.fn();
    render(
      <RestockShopCard
        vm={{ ...base, hasVendors: false }}
        cartQty={0}
        integrated={false}
        onOrder={false}
        onCompare={onCompare}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );
    expect(screen.getByText(/Search the stores you can order from/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Research prices/i }));

    await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/inventory/i/find-prices',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(onCompare).not.toHaveBeenCalled();
  });

  it('a card backed by an active rec offers the Approve / Not now decision', async () => {
    // Regression guard: accept_recommendation is the ONLY path to `accepted`,
    // and `accepted` is what unlocks Mark purchased / Orders / Receiving /
    // realized savings. Before this, no surface rendered the decision at all,
    // so every rec sat at `active` forever.
    fetchMock.mockResolvedValue({ ok: true, status: 200 });
    render(
      <RestockShopCard
        vm={{ ...base, recId: 'rec-9', verdict: 'BUY_NOW', savings: 900 }}
        cartQty={0}
        integrated={false}
        onOrder={false}
        onCompare={vi.fn()}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );
    fireEvent.click(screen.getByText(/Argus recommendation/));
    fireEvent.click(
      screen.getByRole('button', { name: 'Approve buying Nitrile Gloves', hidden: true }),
    );
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/recommendations/rec-9/accept',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
  });

  it('shows the product photo, sourced from the card its own product URL', () => {
    const { container } = render(
      <RestockShopCard
        vm={{ ...base, productUrl: 'https://www.walmart.com/ip/gloves/1' }}
        cartQty={0}
        integrated={false}
        onOrder={false}
        onCompare={vi.fn()}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );
    // Direct proxy src (PM-431) — no next/image optimizer indirection.
    const src = container.querySelector('.rcard-media img')?.getAttribute('src') ?? '';
    const parsed = new URL(src, 'https://x.test');
    expect(parsed.pathname).toBe('/api/product-image');
    expect(parsed.searchParams.get('url')).toBe('https://www.walmart.com/ip/gloves/1');
  });

  it('keeps the photo area (as the icon plate) when the item has no photo to show', () => {
    // Every card gets the same media block whether or not a picture resolves —
    // otherwise a mixed grid of tall and short cards stops lining up.
    const { container } = render(
      <RestockShopCard
        vm={{ ...base, productUrl: null, displayName: '' }}
        cartQty={0}
        integrated={false}
        onOrder={false}
        onCompare={vi.fn()}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );
    expect(container.querySelector('.rcard-media')).not.toBeNull();
    expect(container.querySelector('.rcard-media-fallback')).not.toBeNull();
  });

  it('links the photo and name to the product page, safely', () => {
    render(
      <RestockShopCard
        vm={{ ...base, productUrl: 'https://www.walmart.com/ip/gloves/1' }}
        cartQty={0}
        integrated={false}
        onOrder={false}
        onCompare={vi.fn()}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );
    const link = screen.getByRole('link', { name: /Nitrile Gloves/ });
    expect(link).toHaveAttribute('href', 'https://www.walmart.com/ip/gloves/1');
    expect(link).toHaveAttribute('target', '_blank');
    // Never hand the opened tab a live window.opener back to us.
    expect(link.getAttribute('rel')).toContain('noopener');
  });

  it('renders the head unlinked when there is no product URL', () => {
    // A dead anchor that navigates nowhere is worse than plain text.
    render(
      <RestockShopCard
        vm={{ ...base, productUrl: null }}
        cartQty={0}
        integrated={false}
        onOrder={false}
        onCompare={vi.fn()}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('Nitrile Gloves')).toBeInTheDocument();
  });

  it('keeps the card buttons outside the product link', () => {
    // Regression guard: nesting the actions inside the anchor would make every
    // Compare/add click also navigate to the store.
    const onCompare = vi.fn();
    render(
      <RestockShopCard
        vm={{ ...base, productUrl: 'https://www.walmart.com/ip/gloves/1' }}
        cartQty={0}
        integrated={false}
        onOrder={false}
        onCompare={onCompare}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );
    const link = screen.getByRole('link', { name: /Nitrile Gloves/ });
    const compare = screen.getByRole('button', { name: /Compare .* stores/i });
    expect(link.contains(compare)).toBe(false);
    fireEvent.click(compare);
    expect(onCompare).toHaveBeenCalledOnce();
  });

  it('does not claim to be "best of 1 stores" when there is only one store', () => {
    render(
      <RestockShopCard
        vm={{ ...base, storeCount: 1 }}
        cartQty={0}
        integrated={false}
        onOrder={false}
        onCompare={vi.fn()}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );
    expect(screen.queryByText(/Best of 1 stores/i)).toBeNull();
    expect(screen.getByRole('button', { name: 'Store details' })).toBeInTheDocument();
  });

  it('a card with no rec shows no decision bar', () => {
    render(
      <RestockShopCard
        vm={{ ...base, recId: null }}
        cartQty={0}
        integrated={false}
        onOrder={false}
        onCompare={vi.fn()}
        onQuickAdd={vi.fn()}
        canDecide
      />,
    );
    expect(screen.queryByRole('button', { name: /^Approve/ })).toBeNull();
  });
});
