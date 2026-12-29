import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { CompareStoresModal } from '../compare-stores-modal';
import type { ShopCardVM } from '@/lib/buy/shop-card-vm';
import type { StoreRow } from '@/lib/buy/compare-stores-model';

const ESTIMATE_NOTE =
  'Store prices and arrival times are estimates. The store may send it from a different seller.';
const TOO_LATE_NOTE = '“Too late” means it would arrive after you are expected to run out.';

// The empty state now renders FindStoreButton, which needs the router + toast
// context that AppShell provides in the real app.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

const vm: ShopCardVM = {
  key: 'k',
  itemId: 'item-1',
  displayName: 'Gloves',
  category: 'ppe',
  urgency: 'low',
  savings: null,
  productUrl: null,
  belowPar: 0,
  recId: null,
  recVendorId: null,
  verdict: null,
  why: null,
  onHand: 5,
  par: 10,
  hasVendors: true,
  storeCount: 2,
  priceMin: 2,
  bestStore: 'ShopB',
  bestVendorId: 'b',
  bestNeedsVerification: false,
  bestIsLowest: true,
  packSize: 1,
  packPrice: 2,
  reorderBy: null,
};

const row = (vendorId: string, vendorName: string, over: Partial<StoreRow> = {}): StoreRow => ({
  vendorId,
  vendorName,
  packSize: 1,
  packPrice: 2,
  perUnit: 2,
  arrivalDays: null,
  available: null,
  source: 'stored',
  tooLate: false,
  orderable: false,
  needsVerification: false,
  retailer: null,
  productUrl: null,
  isBest: false,
  meta: null,
  ...over,
});

function respondWith(rows: StoreRow[], notes: string[] = []) {
  vi.mocked(global.fetch).mockResolvedValue({
    ok: true,
    json: () =>
      Promise.resolve({
        ok: true,
        data: { comparison: { rows, notes }, analysis: null, canRefresh: false, refresh: null },
      }),
  } as Response);
}

const openModal = (props: Partial<Parameters<typeof CompareStoresModal>[0]> = {}) =>
  render(
    <CompareStoresModal vm={vm} initialQty={1} onClose={vi.fn()} onAdd={vi.fn()} {...props} />,
  );

beforeEach(() => {
  global.fetch = vi.fn();
  respondWith([
    row('b', 'ShopB', { packPrice: 2, perUnit: 2, isBest: true }),
    row('a', 'ShopA', { packPrice: 3, perUnit: 3 }),
  ]);
});
afterEach(() => vi.restoreAllMocks());

describe('CompareStoresModal', () => {
  it('asks the store comparison for this item', async () => {
    openModal();
    await screen.findByText('ShopB');
    expect(global.fetch).toHaveBeenCalledWith('/api/inventory/item-1/price-analysis', {
      cache: 'no-store',
    });
  });

  it('allows comparison without letting an already-ordered item be added again', async () => {
    const onAdd = vi.fn();
    openModal({ canAdd: false, onAdd });
    expect(await screen.findByText('ShopB')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add to cart/i })).toBeNull();
    expect(onAdd).not.toHaveBeenCalled();
  });

  it('counts a singly-sold item in units, not packs, on the add button', async () => {
    openModal();
    expect(await screen.findByRole('button', { name: /Add to cart/i })).toHaveTextContent(
      'Add to cart · 1 unit',
    );
  });

  it('retries a failed price lookup and shows the recovered stores', async () => {
    vi.mocked(global.fetch).mockRejectedValueOnce(new Error('offline'));
    openModal();
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('ShopB')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('lists stores in the order given, marks the best, and adds the selected store', async () => {
    respondWith([
      row('b', 'ShopB', {
        packSize: 10,
        packPrice: 15.49,
        perUnit: 1.549,
        isBest: true,
        productUrl: 'https://www.amazon.com/dp/B07JGBW826',
      }),
      row('a', 'ShopA', { packPrice: 3, perUnit: 3 }),
    ]);
    const onAdd = vi.fn();
    const onClose = vi.fn();
    openModal({ onAdd, onClose });

    await waitFor(() => expect(screen.getByText('ShopB')).toBeInTheDocument());
    expect(screen.getByText('Best total price')).toBeInTheDocument();
    expect(screen.getAllByTestId('store-name').map((n) => n.textContent)).toEqual([
      'ShopB',
      'ShopA',
    ]);

    // The best store is selected by default.
    fireEvent.click(screen.getByRole('button', { name: /Add to cart/i }));
    expect(onAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'k',
        vendorId: 'b',
        vendorName: 'ShopB',
        packPrice: 15.49,
        packSize: 10,
        unitPrice: 1.549,
        productUrl: 'https://www.amazon.com/dp/B07JGBW826',
      }),
      1,
    );
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('shows a stored quote’s date and never claims a check, stock or a shipping time', async () => {
    respondWith([row('a', 'ShopA', { meta: 'Price from 3 days ago' })]);
    openModal();
    await screen.findByText('ShopA');
    expect(screen.getByTestId('store-meta')).toHaveTextContent('Price from 3 days ago');
    expect(screen.queryAllByText(/checked/i)).toHaveLength(0);
    expect(screen.queryAllByText(/in stock/i)).toHaveLength(0);
    expect(screen.queryAllByText(/ships in/i)).toHaveLength(0);
  });

  it('shows each store’s line as the comparison words it, and none where it has none', async () => {
    respondWith([
      row('a', 'ShopA', { source: 'live', meta: 'Free delivery · arrives in about 5 days' }),
      row('b', 'ShopB', {
        source: 'live',
        meta: 'Includes $2.50 delivery · arrives in about 1 day',
      }),
      row('c', 'ShopC', { source: 'live', meta: null }),
    ]);
    openModal();
    await screen.findByText('ShopA');
    expect(screen.getAllByTestId('store-meta').map((n) => n.textContent)).toEqual([
      'Free delivery · arrives in about 5 days',
      'Includes $2.50 delivery · arrives in about 1 day',
    ]);
  });

  it('marks a store that would arrive after the stock runs out, and shows the notes', async () => {
    respondWith(
      [
        row('a', 'ShopA', { isBest: true }),
        row('b', 'ShopB', { source: 'live', arrivalDays: 14, tooLate: true }),
      ],
      [ESTIMATE_NOTE, TOO_LATE_NOTE],
    );
    openModal();
    await screen.findByText('ShopB');
    expect(screen.getByText('Too late')).toBeInTheDocument();
    expect(screen.getByText(TOO_LATE_NOTE)).toBeInTheDocument();
    expect(screen.getByText(ESTIMATE_NOTE)).toBeInTheDocument();
  });

  it('adds no note of its own when the comparison has none', async () => {
    openModal();
    await screen.findByText('ShopB');
    expect(screen.queryByText(/are estimates/)).toBeNull();
    expect(screen.queryByText(/means it would arrive/)).toBeNull();
  });

  it('cannot choose a product the store says is not available', async () => {
    const onAdd = vi.fn();
    respondWith([
      row('gone', 'ShopGone', { available: false, packPrice: 1, perUnit: 1 }),
      row('a', 'ShopA', { packPrice: 3, perUnit: 3 }),
    ]);
    openModal({ onAdd });
    await screen.findByText('ShopGone');
    expect(screen.getByText('Not available now')).toBeInTheDocument();
    const gone = screen.getByText('ShopGone').closest('button')!;
    expect(gone).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: /Add to cart/i }));
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ vendorId: 'a' }), 1);
  });

  it('links a store the cart can order from to view, and any other store to buy there', async () => {
    respondWith([
      row('a', 'ShopA', { productUrl: 'https://shopa.test/p', orderable: false }),
      row('b', 'ShopB', { productUrl: 'https://www.amazon.com/dp/B07JGBW826', orderable: true }),
      row('c', 'ShopC', { productUrl: null }),
    ]);
    openModal();
    await screen.findByText('ShopA');
    expect(screen.getByRole('link', { name: 'Buy at ShopA' })).toHaveAttribute(
      'href',
      'https://shopa.test/p',
    );
    expect(screen.getByRole('link', { name: 'View ShopB product' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /ShopC/ })).toBeNull();
  });

  it('adds a seller that must be verified first as a line to buy at the store', async () => {
    // The page is on a connected Amazon, but the order would be refused: the
    // cart must not offer to place it.
    respondWith([
      row('v', 'ShopV', {
        productUrl: 'https://www.amazon.com/dp/B07JGBW826',
        retailer: 'amazon',
        orderable: false,
        needsVerification: true,
        isBest: true,
      }),
    ]);
    const onAdd = vi.fn();
    openModal({ onAdd });
    fireEvent.click(await screen.findByRole('button', { name: /Add to cart/i }));
    expect(onAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        vendorId: 'v',
        productUrl: 'https://www.amazon.com/dp/B07JGBW826',
        buyAtStore: true,
      }),
      1,
    );
  });

  it('adds any other seller for the cart to order where it can', async () => {
    const onAdd = vi.fn();
    openModal({ onAdd });
    fireEvent.click(await screen.findByRole('button', { name: /Add to cart/i }));
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ buyAtStore: false }), 1);
  });

  it('prices the order before tax', async () => {
    openModal();
    const button = await screen.findByRole('button', { name: /Add to cart/i });
    const foot = button.closest<HTMLElement>('.restock-modal-foot');
    if (!foot) throw new Error('expected the order footer');
    expect(within(foot).getByText('1 × 1 = 1 unit · before tax')).toBeInTheDocument();
    expect(within(foot).getByText('$2.00')).toBeInTheDocument();
  });

  it('shows the empty state when there are no stores', async () => {
    respondWith([]);
    openModal();
    await waitFor(() => expect(screen.getByText(/No seller linked yet/i)).toBeInTheDocument());
  });
});
