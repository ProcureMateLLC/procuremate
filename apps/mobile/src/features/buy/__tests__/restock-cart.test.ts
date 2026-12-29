import { MAX_PRICE_TOLERANCE, toCents, type MobileStoreOffer } from '@procuremate/shared-types';
import { act, renderHook, waitFor } from '@testing-library/react-native';

import {
  buildPlaceOrderInput,
  cartLineFromOffer,
  cartTotals,
  createRestockCart,
  groupCartByStore,
  useRestockCart,
  type RestockCartLine,
  type RestockCartLineInput,
} from '../restock-cart';

const scope = { userId: 'user-1', organizationId: 'org-1' } as const;
const otherScope = { userId: 'user-1', organizationId: 'org-2' } as const;
const storageKey = '@procuremate/restock-cart:v1:user-1:org-1';
const HOUR = 60 * 60 * 1000;

const ids = {
  paper: '11111111-1111-4111-8111-111111111111',
  gloves: '22222222-2222-4222-8222-222222222222',
  soap: '33333333-3333-4333-8333-333333333333',
  supplyCo: '44444444-4444-4444-8444-444444444444',
  careSupply: '55555555-5555-4555-8555-555555555555',
  main: '66666666-6666-4666-8666-666666666666',
} as const;

const paper: RestockCartLineInput = {
  itemId: ids.paper,
  productName: 'Toilet paper',
  vendorId: ids.supplyCo,
  vendorName: 'SupplyCo',
  retailer: 'amazon',
  retailerLabel: 'Amazon',
  productUrl: 'https://www.amazon.com/dp/B000000001',
  packSize: 24,
  packPriceCents: 1549,
  packs: 2,
};
const gloves: RestockCartLineInput = {
  ...paper,
  itemId: ids.gloves,
  productName: 'Nitrile gloves',
  productUrl: 'https://www.amazon.com/dp/B000000002',
  packSize: 100,
  packPriceCents: 1200,
  packs: 1,
};
const soap: RestockCartLineInput = {
  ...paper,
  itemId: ids.soap,
  productName: 'Hand soap',
  vendorId: ids.careSupply,
  vendorName: 'Care Supply',
  retailer: 'walmart',
  retailerLabel: 'Walmart',
  productUrl: 'https://www.walmart.com/ip/3',
  packSize: 6,
  packPriceCents: 1800,
  packs: 1,
};

function setup(start = 1_000_000) {
  const values = new Map<string, string>();
  let clock = start;
  let readsHeld: Promise<void> = Promise.resolve();
  const cart = createRestockCart(
    {
      getItem: async (key) => {
        await readsHeld;
        return values.get(key) ?? null;
      },
      removeItem: (key) => {
        values.delete(key);
        return Promise.resolve();
      },
      setItem: (key, value) => {
        values.set(key, value);
        return Promise.resolve();
      },
    },
    () => clock,
  );
  return {
    cart,
    values,
    advance: (ms: number) => {
      clock += ms;
    },
    // Keeps every read waiting until the returned release is called.
    holdReads: () => {
      let release: () => void = () => undefined;
      readsHeld = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
  };
}

function line(input: RestockCartLineInput, addedAt = 1_000_000): RestockCartLine {
  return { ...input, addedAt };
}

describe('the cart store', () => {
  it('starts empty and keeps each account and workspace apart', async () => {
    const { cart } = setup();

    await expect(cart.load(scope)).resolves.toEqual([]);
    await cart.use(scope, paper);

    await expect(cart.load(scope)).resolves.toEqual([line(paper)]);
    await expect(cart.load(otherScope)).resolves.toEqual([]);
  });

  it('keeps one store per product: using another store replaces the line in place', async () => {
    const { cart, advance } = setup();
    await cart.use(scope, paper);
    await cart.use(scope, gloves);
    advance(1_000);

    const other = { ...paper, vendorId: ids.careSupply, vendorName: 'Care Supply', packs: 5 };
    await expect(cart.use(scope, other)).resolves.toEqual([line(other, 1_001_000), line(gloves)]);
  });

  it('clamps packs to what one order line accepts', async () => {
    const { cart } = setup();

    await expect(cart.use(scope, { ...paper, packs: 250 })).resolves.toEqual([
      line({ ...paper, packs: 100 }),
    ]);
    await expect(cart.setPacks(scope, ids.paper, 0)).resolves.toEqual([
      line({ ...paper, packs: 1 }),
    ]);
    await expect(cart.setPacks(scope, ids.paper, 3)).resolves.toEqual([
      line({ ...paper, packs: 3 }),
    ]);
    await expect(cart.setPacks(scope, ids.paper, Number.NaN)).resolves.toEqual([
      line({ ...paper, packs: 1 }),
    ]);
  });

  it('changing packs keeps the time the price was captured', async () => {
    const { cart, advance } = setup();
    await cart.use(scope, paper);
    advance(HOUR);

    await expect(cart.setPacks(scope, ids.paper, 4)).resolves.toEqual([
      line({ ...paper, packs: 4 }),
    ]);
  });

  it('leaves the cart alone when asked to change a product it does not hold', async () => {
    const { cart } = setup();
    await cart.use(scope, paper);

    await expect(cart.setPacks(scope, ids.soap, 4)).resolves.toEqual([line(paper)]);
  });

  it('removes lines and forgets an emptied cart', async () => {
    const { cart, values } = setup();
    await cart.use(scope, paper);
    await cart.use(scope, gloves);

    await expect(cart.remove(scope, [ids.paper])).resolves.toEqual([line(gloves)]);
    await expect(cart.remove(scope, [ids.gloves, ids.soap])).resolves.toEqual([]);
    expect(values.has(storageKey)).toBe(false);
  });

  it('refuses a line it could not order, without touching the cart', async () => {
    const { cart } = setup();
    await cart.use(scope, paper);

    await expect(
      cart.use(scope, { ...gloves, productUrl: 'javascript:alert(1)' }),
    ).rejects.toThrow();
    await expect(cart.use(scope, { ...gloves, itemId: 'gloves' })).rejects.toThrow();
    await expect(cart.load(scope)).resolves.toEqual([line(paper)]);
  });

  // A saved price can be stale by the time someone comes back to it, and the
  // approval step sends the prices on screen — so a day-old line is dropped
  // rather than ordered at yesterday's price.
  it('drops lines older than a day when the cart loads', async () => {
    const { cart, advance, values } = setup();
    await cart.use(scope, paper);
    advance(20 * HOUR);
    await cart.use(scope, gloves);
    advance(4 * HOUR);

    await expect(cart.load(scope)).resolves.toEqual([
      line(paper),
      line(gloves, 1_000_000 + 20 * HOUR),
    ]);
    advance(1);
    await expect(cart.load(scope)).resolves.toEqual([line(gloves, 1_000_000 + 20 * HOUR)]);
    expect(JSON.parse(values.get(storageKey) ?? '[]')).toHaveLength(1);
    advance(20 * HOUR);
    await expect(cart.load(scope)).resolves.toEqual([]);
    expect(values.has(storageKey)).toBe(false);
  });

  it('drops a line whose capture time is in the future (the clock moved)', async () => {
    const { cart, advance } = setup();
    await cart.use(scope, paper);
    advance(-1);

    await expect(cart.load(scope)).resolves.toEqual([]);
  });

  it.each([
    ['unreadable JSON', '{bad json'],
    ['a line with an extra field', JSON.stringify([{ ...line(paper), note: 'x' }])],
    ['a line with fractional cents', JSON.stringify([{ ...line(paper), packPriceCents: 15.49 }])],
    ['not a list', JSON.stringify({ lines: [] })],
  ])('removes a corrupt saved cart (%s) and starts empty', async (_label, saved) => {
    const { cart, values } = setup();
    values.set(storageKey, saved);

    await expect(cart.load(scope)).resolves.toEqual([]);
    expect(values.has(storageKey)).toBe(false);
  });

  it('tells only the same account and workspace when its cart changes', async () => {
    const { cart } = setup();
    const mine = jest.fn();
    const theirs = jest.fn();
    const unsubscribe = cart.subscribe(scope, mine);
    cart.subscribe(otherScope, theirs);

    await cart.use(scope, paper);
    expect(mine).toHaveBeenLastCalledWith([line(paper)]);
    await cart.setPacks(scope, ids.paper, 3);
    expect(mine).toHaveBeenLastCalledWith([line({ ...paper, packs: 3 })]);
    await cart.remove(scope, [ids.paper]);
    expect(mine).toHaveBeenLastCalledWith([]);
    expect(theirs).not.toHaveBeenCalled();

    unsubscribe();
    await cart.use(scope, gloves);
    expect(mine).toHaveBeenCalledTimes(3);
  });

  // Sign-out empties the cart: its lines name the workspace's products, stores
  // and prices, and must not stay on a shared handheld.
  it('clears one account and workspace, and tells whoever is showing that cart', async () => {
    const { cart, values } = setup();
    const mine = jest.fn();
    cart.subscribe(scope, mine);
    await cart.use(scope, paper);
    await cart.use(otherScope, gloves);

    await cart.clear(scope);

    expect(values.has(storageKey)).toBe(false);
    expect(mine).toHaveBeenLastCalledWith([]);
    await expect(cart.load(scope)).resolves.toEqual([]);
    await expect(cart.load(otherScope)).resolves.toEqual([line(gloves)]);
  });

  it('applies overlapping changes one after another, losing none', async () => {
    const { cart } = setup();

    await Promise.all([
      cart.use(scope, paper),
      cart.use(scope, gloves),
      cart.setPacks(scope, ids.paper, 7),
      cart.use(scope, soap),
    ]);

    await expect(cart.load(scope)).resolves.toEqual([
      line({ ...paper, packs: 7 }),
      line(gloves),
      line(soap),
    ]);
  });
});

describe('useRestockCart', () => {
  it('shows nothing until there is a signed-in workspace', async () => {
    const { cart } = setup();
    await cart.use(scope, paper);

    const { result } = await renderHook(() => useRestockCart(null, cart));

    expect(result.current).toEqual([]);
  });

  it('shows the saved cart and follows every change to it', async () => {
    const { cart } = setup();
    await cart.use(scope, paper);

    const { result } = await renderHook(() => useRestockCart(scope, cart));
    await waitFor(() => expect(result.current).toEqual([line(paper)]));

    await act(async () => {
      await cart.use(scope, gloves);
    });
    expect(result.current).toEqual([line(paper), line(gloves)]);
  });

  it("never shows one workspace's cart under another", async () => {
    const { cart, holdReads } = setup();
    await cart.use(scope, paper);
    await cart.use(otherScope, soap);

    const { result, rerender } = await renderHook(
      ({ current }: { current: typeof scope | typeof otherScope }) => useRestockCart(current, cart),
      { initialProps: { current: scope } },
    );
    await waitFor(() => expect(result.current).toEqual([line(paper)]));

    // While the other workspace's cart is still loading, nothing is shown.
    const release = holdReads();
    await rerender({ current: otherScope });
    expect(result.current).toEqual([]);

    await act(async () => {
      release();
    });
    await waitFor(() => expect(result.current).toEqual([line(soap)]));
  });
});

describe('cartLineFromOffer', () => {
  const offer: MobileStoreOffer = {
    vendorId: ids.supplyCo,
    vendorName: 'SupplyCo',
    packSize: 24,
    packPriceCents: 1549,
    meta: 'Free delivery · arrives in about 5 days',
    best: true,
    tooLate: false,
    available: true,
    orderable: true,
    retailer: 'amazon',
    retailerLabel: 'Amazon',
    productUrl: 'https://www.amazon.com/dp/B000000001',
    suggestedPacks: 2,
  };

  it('builds a line from an orderable offer, at its suggested packs', () => {
    expect(cartLineFromOffer({ itemId: ids.paper, productName: 'Toilet paper', offer })).toEqual(
      paper,
    );
    expect(
      cartLineFromOffer({
        itemId: ids.paper,
        productName: 'Toilet paper',
        offer: { ...offer, available: null },
      }),
    ).toEqual(paper);
  });

  it.each([
    ['a store the cart cannot order from', { orderable: false }],
    ['a listing the store says is unavailable', { available: false }],
    ['a listing with no product page', { productUrl: null }],
    ['a listing with no store', { retailer: null, retailerLabel: null }],
  ] as const)('refuses %s', (_label, change) => {
    expect(
      cartLineFromOffer({
        itemId: ids.paper,
        productName: 'Toilet paper',
        offer: { ...offer, ...change },
      }),
    ).toBeNull();
  });
});

describe('ordering the cart', () => {
  const lines = [line(paper), line(soap), line(gloves)];

  it('groups lines by store, one order per store, in the order they were added', () => {
    expect(groupCartByStore(lines)).toEqual([
      { retailer: 'amazon', retailerLabel: 'Amazon', lines: [line(paper), line(gloves)] },
      { retailer: 'walmart', retailerLabel: 'Walmart', lines: [line(soap)] },
    ]);
    expect(groupCartByStore([])).toEqual([]);
  });

  it('totals whole cents and adds the approval headroom on top', () => {
    // 2 × $15.49 = $30.98; plus 5% = $32.529, rounded up to the cent.
    expect(cartTotals([line(paper)])).toEqual({ totalCents: 3098, maxCents: 3253 });
    expect(MAX_PRICE_TOLERANCE).toBe(0.05);
    expect(cartTotals([])).toEqual({ totalCents: 0, maxCents: 0 });
  });

  it('builds the order body the server re-prices to the same cent', () => {
    const input = buildPlaceOrderInput(ids.main, [line(paper), line(gloves)]);

    expect(input).toEqual({
      locationId: ids.main,
      approvedTotalCents: 4298,
      lines: [
        {
          recommendationId: null,
          inventoryItemId: ids.paper,
          productUrl: paper.productUrl,
          quantity: 2,
          vendorId: ids.supplyCo,
          packSize: 24,
          unitPriceDollars: 15.49,
        },
        {
          recommendationId: null,
          inventoryItemId: ids.gloves,
          productUrl: gloves.productUrl,
          quantity: 1,
          vendorId: ids.supplyCo,
          packSize: 100,
          unitPriceDollars: 12,
        },
      ],
    });
    // The server turns each price back into cents with toCents and refuses the
    // order unless the lines add up to exactly the approved total.
    const repriced = input.lines.reduce(
      (sum, orderLine) => sum + toCents(orderLine.unitPriceDollars) * orderLine.quantity,
      0,
    );
    expect(repriced).toBe(input.approvedTotalCents);
  });

  it.each([1, 99, 1549, 2999, 3333, 100005])(
    'sends %i cents as a dollar price the server reads back as the same cents',
    (cents) => {
      const input = buildPlaceOrderInput(ids.main, [line({ ...paper, packPriceCents: cents })]);
      expect(toCents(input.lines[0]!.unitPriceDollars)).toBe(cents);
    },
  );

  it('builds the identical body again for a retry of the same lines', () => {
    expect(buildPlaceOrderInput(ids.main, lines)).toEqual(buildPlaceOrderInput(ids.main, lines));
  });
});
