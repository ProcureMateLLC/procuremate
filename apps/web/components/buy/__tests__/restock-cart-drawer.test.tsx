import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { RestockCartDrawer, type ShipToChoice } from '../restock-cart-drawer';
import type { CartApi } from '../restock-cart';

const toastError = vi.fn();
const toastShow = vi.fn();
const toastSuccess = vi.fn();
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ error: toastError, success: toastSuccess, show: toastShow }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const remove = vi.fn();
function cartWith(lines: CartApi['lines']): CartApi {
  const units = lines.reduce((s, l) => s + l.qty, 0);
  const total = lines.reduce((s, l) => s + l.qty * l.unitPrice, 0);
  return {
    cart: Object.fromEntries(lines.map((l) => [l.key, l])),
    lines,
    units,
    total,
    count: lines.length,
    add: vi.fn(),
    setQty: vi.fn(),
    remove,
    clear: vi.fn(),
  };
}

const amazonLine = {
  key: 'a',
  name: 'Gloves',
  category: null,
  vendorId: 'v',
  vendorName: 'Amazon',
  packPrice: 10,
  packSize: 1,
  unitPrice: 10,
  qty: 2,
  itemId: 'item-a',
  productUrl: 'https://www.amazon.com/dp/B07JGBW826',
  recId: 'rec-a',
};

const DRAFT_EMPTY = {
  shipToName: '',
  addressLine1: '',
  addressLine2: '',
  city: '',
  state: '',
  postalCode: '',
  phone: '',
};

const shipTo: ShipToChoice[] = [
  {
    locationId: 'loc-1',
    name: 'Main',
    complete: true,
    preview: '120 Ocean, Brooklyn NY',
    draft: DRAFT_EMPTY,
  },
];

const fetchMock = vi.fn();
const SELLER_A = '11111111-1111-4111-8111-111111111111';
const SELLER_B = '22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('RestockCartDrawer checkout', () => {
  it('keeps the cart usable when platform ordering is unavailable, without suggesting a store connection', () => {
    const cart = cartWith([amazonLine]);
    render(
      <RestockCartDrawer
        cart={cart}
        shipToOptions={shipTo}
        connectedRetailers={['amazon']}
        orderingEnabled={false}
        testMode={false}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText('Gloves')).toBeInTheDocument();
    expect(screen.getByText(/Your cart is saved/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /View at store/ })).toHaveAttribute(
      'href',
      amazonLine.productUrl,
    );
    expect(screen.queryByRole('link', { name: 'Connect a store' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Place .* order/ })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Delivery building' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Increase Gloves' }));
    expect(cart.setQty).toHaveBeenCalledWith('a', 3);
    expect(cart.clear).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows quantities, delivery, and placement immediately without a review step', () => {
    render(
      <RestockCartDrawer
        cart={cartWith([{ ...amazonLine, qty: 2, packSize: 75, packPrice: 5.49 }])}
        shipToOptions={shipTo}
        connectedRetailers={['amazon']}
        testMode={false}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText('2 packs × 75 = 150 units total')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Delivery building' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Place Amazon order · $10.98' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /Review order/ })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    'offers store search for a quote without a product link when ordering is %s',
    (orderingEnabled) => {
      // A research quote from a store Zinc cannot order from, with no product
      // page on file — the line the Buy board adds for the cheapest offer.
      const costcoLine = {
        ...amazonLine,
        key: 'w',
        name: 'water',
        vendorName: 'Costco Business',
        packPrice: 6.3,
        packSize: 35,
        unitPrice: 0.18,
        qty: 1,
        itemId: 'item-w',
        productUrl: null,
        recId: null,
      };
      const cart = cartWith([costcoLine]);
      const onClose = vi.fn();
      render(
        <RestockCartDrawer
          cart={cart}
          shipToOptions={shipTo}
          connectedRetailers={[]}
          orderingEnabled={orderingEnabled}
          testMode={false}
          onClose={onClose}
        />,
      );
      expect(screen.getByText('at Costco Business')).toBeInTheDocument();
      expect(screen.queryByText('no store')).toBeNull();
      expect(screen.getByText('No product link is saved for this quote.')).toBeInTheDocument();
      const findStore = screen.getByRole('link', { name: 'Search stores for water' });
      expect(findStore).toHaveAttribute('href', '/buy?q=water');
      findStore.addEventListener('click', (event) => event.preventDefault());
      fireEvent.click(findStore);
      expect(onClose).toHaveBeenCalledOnce();
      expect(screen.getByText(/Your cart is saved/)).toBeInTheDocument();
      expect(screen.queryByText(/connect a supported store/i)).toBeNull();
      expect(screen.queryByRole('button', { name: /Place .* order/i })).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(cart.remove).not.toHaveBeenCalled();
      expect(cart.clear).not.toHaveBeenCalled();
    },
  );

  it('keeps the real store link for an unsupported retailer without suggesting a connection', () => {
    const productUrl = 'https://www.costco.com/water.html';
    render(
      <RestockCartDrawer
        cart={cartWith([{ ...amazonLine, vendorName: 'Costco', productUrl }])}
        shipToOptions={shipTo}
        connectedRetailers={[]}
        testMode={false}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole('link', { name: /View at store/ })).toHaveAttribute('href', productUrl);
    expect(screen.queryByRole('link', { name: /Search stores/ })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Connect a store' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Place .* order/i })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps order feedback visible when store search is clicked during a pending order', async () => {
    let resolveOrder!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveOrder = resolve;
      }),
    );
    const onClose = vi.fn();
    const cart = cartWith([
      amazonLine,
      { ...amazonLine, key: 'water', name: 'water', vendorName: 'Costco', productUrl: null },
    ]);
    render(
      <RestockCartDrawer
        cart={cart}
        shipToOptions={shipTo}
        connectedRetailers={['amazon']}
        testMode={false}
        onClose={onClose}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Place Amazon order/i }));
    const findStore = screen.getByRole('link', { name: 'Search stores for water' });
    expect(findStore).toHaveAttribute('aria-disabled', 'true');
    expect(findStore).toHaveAttribute('tabindex', '-1');
    expect(fireEvent.click(findStore)).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    resolveOrder(
      new Response(JSON.stringify({ ok: false, error: { code: 'provider_error' } }), {
        status: 502,
      }),
    );
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(findStore).toHaveAttribute('aria-disabled', 'false');
    expect(findStore).not.toHaveAttribute('tabindex');
    findStore.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(findStore);
    expect(onClose).toHaveBeenCalledOnce();
    expect(cart.remove).not.toHaveBeenCalled();
    expect(cart.clear).not.toHaveBeenCalled();
  });

  it('never offers a placement to staff even with a restored cart and connected store', () => {
    render(
      <RestockCartDrawer
        cart={cartWith([amazonLine])}
        shipToOptions={shipTo}
        connectedRetailers={['amazon']}
        testMode={false}
        canPurchase={false}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: /Place .* order/i })).toBeNull();
    expect(screen.getByText('An owner or manager places purchases.')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renders the real selected address, not a hardcoded one', () => {
    render(
      <RestockCartDrawer
        cart={cartWith([amazonLine])}
        shipToOptions={shipTo}
        connectedRetailers={['amazon']}
        testMode={false}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText(/120 Ocean, Brooklyn NY/)).toBeInTheDocument();
    // The placebo strings are gone.
    expect(screen.queryByText(/Workspace card/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Receiving dock/i)).not.toBeInTheDocument();
  });

  it('shows the test-mode banner when in test mode', () => {
    render(
      <RestockCartDrawer
        cart={cartWith([amazonLine])}
        shipToOptions={shipTo}
        connectedRetailers={['amazon']}
        testMode={true}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText(/Test mode/i)).toBeInTheDocument();
  });

  it('does not offer to place an order when the retailer is not connected', () => {
    render(
      <RestockCartDrawer
        cart={cartWith([amazonLine])}
        shipToOptions={shipTo}
        connectedRetailers={[]}
        testMode={false}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: /Place .* order/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Connect your Amazon account/i)).toBeInTheDocument();
  });

  it('places the order and maps a provider error code to plain copy', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: () => Promise.resolve({ ok: false, error: { code: 'provider_error' } }),
    });
    render(
      <RestockCartDrawer
        cart={cartWith([{ ...amazonLine, packSize: 12 }])}
        shipToOptions={shipTo}
        connectedRetailers={['amazon']}
        testMode={false}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Place Amazon order/i }));

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    // A provider error may mean the order WAS placed — never claim it wasn't;
    // send the user to Orders to check instead of promising "nothing charged".
    expect(toastError.mock.calls[0]![0]).toMatch(/Check the Orders tab|may already be placed/i);

    // POST hit the ordering endpoint with the approved cents total.
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/ordering/orders');
    const body: unknown = JSON.parse((init as RequestInit).body as string);
    expect(body).toMatchObject({
      approvedTotalCents: 2000,
      lines: [{ quantity: 2, packSize: 12, vendorId: amazonLine.vendorId, unitPriceDollars: 10 }],
    });
  });

  it('turns an unverified-seller refusal into one tap that verifies the order’s sellers', async () => {
    const refused = {
      ok: false,
      json: () =>
        Promise.resolve({
          ok: false,
          error: { code: 'vendor_unverified', message: 'This seller needs to be verified.' },
        }),
    };
    const fine = { ok: true, json: () => Promise.resolve({ ok: true, data: {} }) };
    fetchMock
      .mockResolvedValueOnce(refused)
      .mockResolvedValueOnce(fine)
      .mockResolvedValueOnce(fine)
      .mockResolvedValueOnce(refused);
    render(
      <RestockCartDrawer
        cart={cartWith([
          { ...amazonLine, vendorId: SELLER_A },
          { ...amazonLine, key: 'b', itemId: 'item-b', vendorId: SELLER_A },
          { ...amazonLine, key: 'c', itemId: 'item-c', vendorId: SELLER_B },
          // A price with no vendor row: nothing a tap can verify.
          { ...amazonLine, key: 'd', itemId: 'item-d', vendorId: 'v:canon-d' },
        ])}
        shipToOptions={shipTo}
        connectedRetailers={['amazon']}
        testMode={false}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Place Amazon order/i }));

    await waitFor(() => expect(toastShow).toHaveBeenCalledOnce());
    const toast = toastShow.mock.calls[0]![0] as {
      title: string;
      action: { label: string; onClick: () => void };
    };
    expect(toast.title).toMatch(/needs to be verified/);
    expect(toast.action.label).toBe('Mark sellers verified');

    toast.action.onClick();
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    // One PATCH per distinct seller in the refused order, clearing only the flag.
    const patches = fetchMock.mock.calls.slice(1, 3);
    expect(patches.map(([url]) => url as string)).toEqual([
      `/api/vendors/${SELLER_A}`,
      `/api/vendors/${SELLER_B}`,
    ]);
    for (const [, init] of patches) {
      expect((init as RequestInit).method).toBe('PATCH');
      expect(JSON.parse((init as RequestInit).body as string)).toEqual({
        verify_before_ordering: false,
      });
    }

    // Refused again after verifying them: the refused seller is not on these
    // lines, so the tap is not offered a second time.
    fireEvent.click(screen.getByRole('button', { name: /Place Amazon order/i }));
    await waitFor(() => expect(toastShow).toHaveBeenCalledTimes(2));
    const again = toastShow.mock.calls[1]![0] as { action: { label: string } };
    expect(again.action.label).toBe('Open vendors');
  });

  it('lets a buy-at-store line verify its seller and become orderable here', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ ok: true }) });
    const cart = cartWith([{ ...amazonLine, vendorId: SELLER_A, buyAtStore: true }]);
    render(
      <RestockCartDrawer
        cart={cart}
        shipToOptions={shipTo}
        connectedRetailers={['amazon']}
        testMode={false}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText(/Buy at the store · 1/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Mark seller verified' }));

    await waitFor(() =>
      expect(cart.add).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'a', vendorId: SELLER_A, buyAtStore: false }),
        2,
      ),
    );
    expect(fetchMock).toHaveBeenCalledWith(`/api/vendors/${SELLER_A}`, expect.anything());
  });

  it('stops the cart’s + at the 100 packs one order can hold', () => {
    render(
      <RestockCartDrawer
        cart={cartWith([{ ...amazonLine, qty: 100 }])}
        shipToOptions={shipTo}
        connectedRetailers={['amazon']}
        testMode={false}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: 'Increase Gloves' })).toBeDisabled();
    expect(screen.getByText(/One order holds up to 100/)).toBeInTheDocument();
  });

  it('reaches the placed state with the real provider order id on success', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: { providerOrderId: 'ord_REAL_1' } }),
    });
    render(
      <RestockCartDrawer
        cart={cartWith([amazonLine])}
        shipToOptions={shipTo}
        connectedRetailers={['amazon']}
        testMode={false}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Place Amazon order/i }));

    await waitFor(() => expect(screen.getByText('ord_REAL_1')).toBeInTheDocument());
    expect(
      screen.getByText(/counts update when someone checks it in at Receiving/i),
    ).toBeInTheDocument();
    expect(remove).toHaveBeenCalledWith('a');
  });

  // PM-633: one store placed and another refused. Only the placed store's lines
  // leave the cart; the refused store's stay, ready to retry, and the placed
  // order is never sent again.
  it('keeps the refused store’s lines when another store’s order went through', async () => {
    const walmartLine = {
      ...amazonLine,
      key: 'w',
      name: 'Wipes',
      vendorName: 'Walmart',
      itemId: 'item-w',
      productUrl: 'https://www.walmart.com/ip/231220332',
      recId: 'rec-w',
    };
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: { providerOrderId: 'ord_AMZ' } }),
      })
      .mockResolvedValueOnce({
        ok: false,
        json: () =>
          Promise.resolve({
            ok: false,
            error: { code: 'provider_rejected', message: 'Walmart is out of stock.' },
          }),
      });
    const props = {
      shipToOptions: shipTo,
      connectedRetailers: ['amazon', 'walmart'],
      testMode: false,
      onClose: vi.fn(),
    };
    const { rerender } = render(
      <RestockCartDrawer cart={cartWith([amazonLine, walmartLine])} {...props} />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Place Amazon order/i }));
    await waitFor(() => expect(screen.getByText('ord_AMZ')).toBeInTheDocument());
    expect(remove.mock.calls).toEqual([['a']]);

    // The cart now holds only Walmart's line, as the parent re-renders it.
    rerender(<RestockCartDrawer cart={cartWith([walmartLine])} {...props} />);
    fireEvent.click(screen.getByRole('button', { name: /Back to remaining items/i }));
    expect(screen.queryByRole('button', { name: /Place Amazon order/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Place Walmart order/i }));

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(remove.mock.calls).toEqual([['a']]);
    expect(screen.getByRole('button', { name: /Place Walmart order/i })).toBeInTheDocument();
    const sent = fetchMock.mock.calls.map(
      ([, init]) =>
        (JSON.parse((init as RequestInit).body as string) as { lines: { productUrl: string }[] })
          .lines[0]!.productUrl,
    );
    expect(sent).toEqual([amazonLine.productUrl, walmartLine.productUrl]);
  });

  it.each([
    ['failed', true],
    ['cancelled', true],
    ['order_failed', false],
    ['cancelled_by_retailer', false],
  ])('keeps the cart when the store returned %s (replay: %s)', async (status, alreadyPlaced) => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          ok: true,
          data: { orderId: 'o-1', providerOrderId: 'ord_OLD', status, alreadyPlaced },
        }),
    });
    render(
      <RestockCartDrawer
        cart={cartWith([amazonLine])}
        shipToOptions={shipTo}
        connectedRetailers={['amazon']}
        testMode={false}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Place Amazon order/i }));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        'Amazon didn’t complete this order, so nothing was bought. See why under Orders, then try again with the same items.',
      ),
    );
    expect(screen.queryByText('ord_OLD')).not.toBeInTheDocument();
    expect(screen.queryByText(/Order placed/i)).not.toBeInTheDocument();
    expect(remove).not.toHaveBeenCalled();
  });

  // No dead-end: an incomplete building shows the address form inline, and the
  // place button stays disabled until it's filled — the user never leaves.
  it('shows the inline address form (not a dead-end link) for an incomplete building', () => {
    render(
      <RestockCartDrawer
        cart={cartWith([amazonLine])}
        shipToOptions={[
          { locationId: 'loc-1', name: 'Main', complete: false, preview: null, draft: DRAFT_EMPTY },
        ]}
        connectedRetailers={['amazon']}
        testMode={false}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByLabelText(/Street address/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Save delivery address/i })).toBeInTheDocument();
    // The place button is present but disabled until the address exists.
    expect(screen.getByRole('button', { name: /Place Amazon order/i })).toBeDisabled();
    expect(screen.getByText(/Add the delivery address above/i)).toBeInTheDocument();
  });

  it('sends the per-line cents total the server recomputes, not the float total rounded once', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: { providerOrderId: 'ord_2' } }),
    });
    render(
      <RestockCartDrawer
        cart={cartWith([
          { ...amazonLine, key: 'a', qty: 3, packPrice: 4.998, unitPrice: 4.998 },
          {
            ...amazonLine,
            key: 'b',
            itemId: 'item-b',
            qty: 1,
            packPrice: 34.995,
            unitPrice: 34.995,
          },
        ])}
        shipToOptions={shipTo}
        connectedRetailers={['amazon']}
        testMode={false}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Place Amazon order/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string) as {
      approvedTotalCents: number;
    };
    // 4.998 × 3 + 34.995 = 49.989 rounds once to 4999; per line it is 1500 + 3500.
    expect(body.approvedTotalCents).toBe(5000);
  });
});

describe('RestockCartDrawer thumbnails (PM-520)', () => {
  const drawer = (lines: CartApi['lines'], imageForItem?: (itemId: string) => string | null) =>
    render(
      <RestockCartDrawer
        cart={cartWith(lines)}
        shipToOptions={shipTo}
        connectedRetailers={['amazon']}
        testMode={false}
        onClose={vi.fn()}
        imageForItem={imageForItem}
      />,
    ) && document.querySelector('.restock-cart-line img');

  const photo = 'https://m.media-amazon.com/images/I/81sQ802xiDL._AC_UL320_.jpg';
  const proxied = `/api/product-image?url=${encodeURIComponent(photo)}`;

  it('shows the line’s own retailer photo', () => {
    expect(drawer([{ ...amazonLine, imageUrl: photo }])).toHaveAttribute('src', proxied);
  });

  it('borrows the item card’s photo for a line saved without one', () => {
    expect(drawer([amazonLine], (id) => (id === 'item-a' ? photo : null))).toHaveAttribute(
      'src',
      proxied,
    );
  });
});
