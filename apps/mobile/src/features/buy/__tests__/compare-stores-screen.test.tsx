import {
  MOBILE_API_VERSION,
  type MobileStoreComparison,
  type MobileStoreOffer,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { loadItemOffers } from '../../../lib/api/buying';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../../lib/query/query-key';
import { CompareStoresScreen } from '../compare-stores-screen';

jest.mock('../../../lib/api/buying', () => ({ loadItemOffers: jest.fn() }));
jest.mock('../store-search', () => {
  const { Text: MockText } = jest.requireActual('react-native');
  return {
    StoreSearch: ({ query, resultsCaption }: { query: string; resultsCaption?: string }) => (
      <MockText>{`Store search for ${query}: ${resultsCaption ?? 'the default caption'}`}</MockText>
    ),
  };
});

const loadOffersMock = jest.mocked(loadItemOffers);
const queryClients = new Set<QueryClient>();

const ids = {
  item: '11111111-1111-4111-8111-111111111111',
  amazon: '22222222-2222-4222-8222-222222222222',
  costco: '33333333-3333-4333-8333-333333333333',
  walmart: '44444444-4444-4444-8444-444444444444',
  target: '55555555-5555-4555-8555-555555555555',
} as const;

const bootstrap: ReadyMobileBootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor Housing', vertical: 'nursing_home' },
  role: 'manager',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: false,
    atomic_scan_commit: false,
    atomic_receiving: false,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: false,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: false,
  },
  unreadNotifications: 0,
  serverTime: '2026-09-23T12:00:00.000Z',
};

const amazon: MobileStoreOffer = {
  vendorId: ids.amazon,
  vendorName: 'Amazon',
  packSize: 24,
  packPriceCents: 1549,
  meta: 'Free delivery · arrives in about 5 days',
  best: true,
  tooLate: false,
  available: true,
  orderable: true,
  retailer: 'amazon',
  retailerLabel: 'Amazon',
  productUrl: 'https://www.amazon.com/dp/B000PAPER',
  suggestedPacks: 2,
};

const comparison: MobileStoreComparison = {
  productName: 'Toilet paper',
  offers: [
    amazon,
    {
      ...amazon,
      vendorId: ids.costco,
      vendorName: 'Costco',
      packSize: 1,
      packPriceCents: 89,
      meta: 'Price from 3 days ago',
      best: false,
      tooLate: true,
      available: null,
      orderable: false,
      retailer: null,
      retailerLabel: null,
      productUrl: 'https://www.costco.com/paper',
      suggestedPacks: 1,
    },
    {
      ...amazon,
      vendorId: ids.walmart,
      vendorName: 'Walmart',
      packPriceCents: 1699,
      best: false,
      available: false,
      retailer: 'walmart',
      retailerLabel: 'Walmart',
      productUrl: 'https://www.walmart.com/ip/paper',
    },
    {
      ...amazon,
      vendorId: ids.target,
      vendorName: 'Corner Supply',
      packPriceCents: 1799,
      best: false,
      meta: null,
      orderable: false,
      retailer: null,
      retailerLabel: null,
      productUrl: null,
    },
  ],
  notes: ['Delivery times are estimates from each store.'],
  onTheWay: false,
};

beforeEach(() => {
  loadOffersMock.mockReset();
});

afterEach(async () => {
  await cleanup();
  for (const queryClient of queryClients) queryClient.clear();
  queryClients.clear();
});

it("lays out each store's delivered price and puts the chosen offer on the order", async () => {
  loadOffersMock.mockResolvedValue(comparison);
  const onUse = jest.fn().mockResolvedValue(undefined);
  await renderCompare({ onUse });

  expect(await screen.findByText('Toilet paper')).toBeTruthy();
  const amazonRow = screen.getByTestId(`store-offer-${ids.amazon}`);
  expect(within(amazonRow).getByText('Best total price')).toBeTruthy();
  expect(within(amazonRow).getByText('Free delivery · arrives in about 5 days')).toBeTruthy();
  expect(within(amazonRow).getByText('$15.49 per pack of 24')).toBeTruthy();
  expect(within(amazonRow).getByRole('button', { name: 'View Amazon product' })).toBeTruthy();

  const costcoRow = screen.getByTestId(`store-offer-${ids.costco}`);
  expect(within(costcoRow).getByText('Too late')).toBeTruthy();
  expect(within(costcoRow).getByText('$0.89 each')).toBeTruthy();
  expect(within(costcoRow).queryByRole('button', { name: /^Use / })).toBeNull();

  expect(screen.getByText('Delivery times are estimates from each store.')).toBeTruthy();
  expect(screen.queryByText('This item is already on the way.')).toBeNull();

  await fireEvent.press(within(amazonRow).getByRole('button', { name: 'Use Amazon' }));
  expect(onUse).toHaveBeenCalledWith({
    itemId: ids.item,
    productName: 'Toilet paper',
    vendorId: ids.amazon,
    vendorName: 'Amazon',
    retailer: 'amazon',
    retailerLabel: 'Amazon',
    productUrl: 'https://www.amazon.com/dp/B000PAPER',
    packSize: 24,
    packPriceCents: 1549,
    packs: 2,
  });
  expect(loadOffersMock).toHaveBeenCalledWith(ids.item, { signal: expect.any(AbortSignal) });
});

it('offers a store it cannot order from as a link to that store', async () => {
  loadOffersMock.mockResolvedValue(comparison);
  const onOpenOffer = jest.fn().mockResolvedValue(undefined);
  await renderCompare({ onOpenOffer });

  await fireEvent.press(await screen.findByRole('button', { name: 'Buy at Costco' }));
  expect(onOpenOffer).toHaveBeenCalledWith('https://www.costco.com/paper');

  // Not available now: no Use, and a store with no product page has no link.
  const walmartRow = screen.getByTestId(`store-offer-${ids.walmart}`);
  expect(within(walmartRow).getByText('Not available now')).toBeTruthy();
  expect(within(walmartRow).queryByRole('button', { name: 'Use Walmart' })).toBeNull();
  const cornerRow = screen.getByTestId(`store-offer-${ids.target}`);
  expect(within(cornerRow).queryByRole('button')).toBeNull();
});

it('keeps quotes without product links useful with the existing store search', async () => {
  loadOffersMock.mockResolvedValue({
    ...comparison,
    offers: [{ ...amazon, productUrl: null, orderable: false }],
  });
  const onUse = jest.fn();
  const manager = await renderCompare({ onUse });
  expect(await screen.findByText('No product link is saved for this quote.')).toBeTruthy();
  expect(screen.getByText(/Store search for Toilet paper:/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Use / })).toBeNull();
  expect(onUse).not.toHaveBeenCalled();
  await manager.view.unmount();

  await renderCompare({ role: 'staff' });
  expect(await screen.findByText('No product link is saved for this quote.')).toBeTruthy();
  expect(screen.getByText('Ask an owner or manager to search other stores.')).toBeTruthy();
  expect(screen.queryByText(/Store search for/)).toBeNull();
});

// The web board's rule: an item with an order on the way is not ordered again.
it('offers no store for an item already on the way, and keeps each store link', async () => {
  loadOffersMock.mockResolvedValue({ ...comparison, onTheWay: true });
  const onOpenOffer = jest.fn().mockResolvedValue(undefined);
  await renderCompare({ onOpenOffer });

  expect(await screen.findByText('This item is already on the way.')).toBeTruthy();
  expect(screen.getByText('$15.49 per pack of 24')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Use / })).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'View Amazon product' }));
  expect(onOpenOffer).toHaveBeenCalledWith('https://www.amazon.com/dp/B000PAPER');
  expect(screen.getByRole('button', { name: 'Buy at Costco' })).toBeTruthy();
});

it('explains when a store page cannot open', async () => {
  loadOffersMock.mockResolvedValue(comparison);
  await renderCompare({ onOpenOffer: jest.fn().mockRejectedValue(new Error('No browser')) });

  await fireEvent.press(await screen.findByRole('button', { name: 'Buy at Costco' }));
  expect(await screen.findByText('Store page could not open')).toBeTruthy();
  expect(screen.getByText('No browser')).toBeTruthy();
});

it('never lets staff put an offer on an order', async () => {
  loadOffersMock.mockResolvedValue(comparison);
  await renderCompare({ role: 'staff' });

  expect(await screen.findByText('$15.49 per pack of 24')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Use / })).toBeNull();
});

it('keeps the person on the comparison when the offer cannot be added', async () => {
  loadOffersMock.mockResolvedValue(comparison);
  const onUse = jest.fn().mockRejectedValue(new Error('Storage full'));
  await renderCompare({ onUse });

  await fireEvent.press(await screen.findByRole('button', { name: 'Use Amazon' }));
  expect(await screen.findByText("Couldn't add this to your order. Try again.")).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Use Amazon' })).toBeTruthy();
});

it('turns no store prices into a next step for managers and a clear hand-off for staff', async () => {
  loadOffersMock.mockResolvedValue({
    productName: 'Toilet paper',
    offers: [],
    notes: [],
    onTheWay: false,
  });
  const manager = await renderCompare();
  expect(await screen.findByText('No store prices yet')).toBeTruthy();
  // The person tracks this product, so the results are other listings of it.
  expect(
    screen.getByText(
      'Store search for Toilet paper: Other listings for this product. Open one at its store to buy it.',
    ),
  ).toBeTruthy();
  await manager.view.unmount();

  await renderCompare({ role: 'staff' });
  expect(await screen.findByText('No store prices yet')).toBeTruthy();
  expect(screen.getByText('Ask an owner or manager to search other stores.')).toBeTruthy();
  expect(screen.queryByText(/Store search for/)).toBeNull();
});

it('retries a failed comparison on request', async () => {
  loadOffersMock
    .mockRejectedValueOnce({ kind: 'timeout', message: 'The request took too long.' })
    .mockResolvedValueOnce(comparison);
  await renderCompare();

  expect(await screen.findByText("Store prices couldn't load")).toBeTruthy();
  expect(screen.getByText('The request took too long.')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('$15.49 per pack of 24')).toBeTruthy();
});

it('shows Restock as coming soon when it is not switched on', async () => {
  loadOffersMock.mockRejectedValueOnce({
    kind: 'forbidden',
    status: 403,
    message: 'Restock is coming soon.',
    code: 'restock_unavailable',
  });
  await renderCompare();

  expect(await screen.findByText('Restock is coming soon')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

it('asks the stores at most every ten minutes, and never again on its own after a failure', async () => {
  loadOffersMock.mockResolvedValue(comparison);
  const { queryClient } = await renderCompare();
  await screen.findByText('$15.49 per pack of 24');

  const query = queryClient.getQueryCache().find({
    queryKey: mobileProductQueryKey(
      { userId: 'user-1', organizationId: 'org-1' },
      'item-offers',
      ids.item,
    ),
  });
  expect(query?.options).toEqual(
    expect.objectContaining({ retry: false, refetchOnWindowFocus: false, staleTime: 600_000 }),
  );
});

it('goes back from the header', async () => {
  loadOffersMock.mockResolvedValue(comparison);
  const onBack = jest.fn();
  await renderCompare({ onBack });

  await fireEvent.press(screen.getByRole('button', { name: 'Back to item' }));
  expect(onBack).toHaveBeenCalledTimes(1);
});

async function renderCompare({
  onBack = jest.fn(),
  onOpenOffer = jest.fn().mockResolvedValue(undefined),
  onUse = jest.fn().mockResolvedValue(undefined),
  role = 'manager',
}: Readonly<{
  onBack?: () => void;
  onOpenOffer?: (url: string) => Promise<void>;
  onUse?: (line: unknown) => Promise<void>;
  role?: ReadyMobileBootstrap['role'];
}> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1 } } });
  queryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const view = await render(
    <CompareStoresScreen
      bootstrap={{ ...bootstrap, role }}
      itemId={ids.item}
      onBack={onBack}
      onOpenOffer={onOpenOffer}
      onUse={onUse}
    />,
    { wrapper: Wrapper },
  );
  return { queryClient, view };
}
