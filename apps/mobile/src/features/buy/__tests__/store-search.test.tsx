import type { MobileStoreSearch } from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { searchOtherStores } from '../../../lib/api/shopping';
import { eventHandler } from '../../../test/event-handler';
import { StoreSearch } from '../store-search';

jest.mock('../../../lib/api/shopping', () => ({ searchOtherStores: jest.fn() }));
jest.mock('../../../components/ui/product-image', () => {
  const { Text } = jest.requireActual('react-native');
  return {
    ProductImage: ({ name, sourceUrl }: { name: string; sourceUrl: string | null }) => (
      <Text>{`Photo of ${name} from ${sourceUrl ?? 'nowhere'}`}</Text>
    ),
  };
});

const searchMock = jest.mocked(searchOtherStores);
const queryClients = new Set<QueryClient>();

const results: MobileStoreSearch = {
  query: 'nitrile gloves',
  searchedRetailers: 2,
  offers: [
    {
      retailer: 'amazon',
      retailerLabel: 'Amazon',
      title: 'Medium nitrile gloves, 100 count',
      brand: 'Medline',
      imageUrl: 'https://images.example/gloves.jpg',
      unitPrice: 0.12,
      packPrice: 12,
      packSize: 100,
      shipping: null,
      productUrl: 'https://www.amazon.com/dp/B000GLOVES',
    },
    {
      // $44.50 for 1,000: the per-glove price rounds to 4¢, which is $40.00 a box.
      retailer: 'target',
      retailerLabel: 'Target',
      title: 'Nitrile gloves, 1000 count',
      brand: null,
      imageUrl: null,
      unitPrice: 0.04,
      packPrice: 44.5,
      packSize: 1000,
      shipping: null,
      productUrl: 'https://www.target.com/p/gloves-1000',
    },
    {
      retailer: 'walmart',
      retailerLabel: 'Walmart',
      title: 'Exam gloves',
      brand: null,
      imageUrl: null,
      unitPrice: 9.5,
      packPrice: 9.5,
      packSize: null,
      shipping: 0,
      productUrl: 'https://www.walmart.com/ip/123',
    },
  ],
};

beforeEach(() => {
  searchMock.mockReset();
});

afterEach(async () => {
  await cleanup();
  for (const queryClient of queryClients) queryClient.clear();
  queryClients.clear();
});

it('searches only when asked, says it spends AI credit, and opens a result at its store', async () => {
  searchMock.mockResolvedValue(results);
  const onOpenOffer = jest.fn().mockResolvedValue(undefined);
  await renderSearch({ onOpenOffer });

  expect(screen.getByText('Searching other stores uses AI credit.')).toBeTruthy();
  expect(searchMock).not.toHaveBeenCalled();

  await fireEvent.press(
    screen.getByRole('button', { name: 'Search other stores for "nitrile gloves"' }),
  );
  expect(searchMock).toHaveBeenCalledTimes(1);
  expect(searchMock.mock.calls[0]?.[0]).toBe('nitrile gloves');

  expect(await screen.findByText('Medium nitrile gloves, 100 count')).toBeTruthy();
  expect(
    screen.getByText("You don't track these yet. Open one at its store to buy it."),
  ).toBeTruthy();
  expect(screen.getByText('Medline · Amazon · pack of 100')).toBeTruthy();
  expect(screen.getByText('$12.00 per pack')).toBeTruthy();
  // The store's own price for one purchase, never rebuilt from a rounded unit price.
  expect(screen.getByText('$44.50 per pack')).toBeTruthy();
  expect(screen.queryByText('$40.00 per pack')).toBeNull();
  // The listing's own photo first, else the photo on its product page.
  expect(
    screen.getByText(
      'Photo of Medium nitrile gloves, 100 count from https://images.example/gloves.jpg',
    ),
  ).toBeTruthy();
  expect(screen.getByText('Photo of Exam gloves from https://www.walmart.com/ip/123')).toBeTruthy();
  expect(screen.getByText('$9.50 per listing · pack size unknown')).toBeTruthy();

  await fireEvent.press(screen.getByRole('button', { name: 'View at Walmart' }));
  expect(onOpenOffer).toHaveBeenCalledWith('https://www.walmart.com/ip/123');
});

it('says what the results are to the person searching', async () => {
  searchMock.mockResolvedValue(results);
  await renderSearch({
    resultsCaption: 'Other listings for this product. Open one at its store to buy it.',
  });

  await fireEvent.press(
    screen.getByRole('button', { name: 'Search other stores for "nitrile gloves"' }),
  );
  expect(
    await screen.findByText('Other listings for this product. Open one at its store to buy it.'),
  ).toBeTruthy();
  expect(
    screen.queryByText("You don't track these yet. Open one at its store to buy it."),
  ).toBeNull();
});

it('sends one search for a double tap while it is running', async () => {
  let finish: ((value: MobileStoreSearch) => void) | undefined;
  searchMock.mockReturnValue(
    new Promise<MobileStoreSearch>((resolve) => {
      finish = resolve;
    }),
  );
  await renderSearch();

  const press = eventHandler(
    screen.getByRole('button', { name: 'Search other stores for "nitrile gloves"' }),
    'onPress',
  );
  let pressHandled = false;
  try {
    await act(async () => {
      void Promise.resolve(press()).then(() => {
        pressHandled = true;
      });
    });
    // The tap stays in flight until the stores answer, which is what turns a
    // second tap away.
    expect(pressHandled).toBe(false);
    expect(screen.getByRole('button', { name: 'Searching other stores' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ busy: true, disabled: true }),
    );
    await act(async () => {
      void press();
    });
    expect(searchMock).toHaveBeenCalledTimes(1);
  } finally {
    // Never left pending, even when an assertion fails: a search that never
    // answers keeps Jest from exiting.
    await act(async () => {
      finish?.(results);
    });
  }
  expect(await screen.findByText('Exam gloves')).toBeTruthy();
});

it('says plainly when the stores had no match', async () => {
  searchMock.mockResolvedValue({ query: 'nitrile gloves', searchedRetailers: 2, offers: [] });
  await renderSearch();

  await fireEvent.press(
    screen.getByRole('button', { name: 'Search other stores for "nitrile gloves"' }),
  );
  expect(await screen.findByText('No matching products at the stores we searched.')).toBeTruthy();
});

it.each([true, false])(
  'qualifies partial results with offers=%s and waits for an explicit retry',
  async (hasOffers) => {
    searchMock
      .mockImplementationOnce((_query, options) => {
        options?.onPartial?.(true);
        return Promise.resolve({
          ...results,
          searchedRetailers: 1,
          offers: hasOffers ? results.offers : [],
        });
      })
      .mockResolvedValueOnce(results);
    const onOpenOffer = jest.fn();
    await renderSearch({ onOpenOffer });
    const button = () =>
      screen.getByRole('button', { name: 'Search other stores for "nitrile gloves"' });
    await fireEvent.press(button());
    expect(
      await screen.findByText(
        "Some stores couldn't be searched. Results from 1 store. Try searching again.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText('No matching products at the stores we searched.')).toBeNull();
    expect(searchMock).toHaveBeenCalledTimes(1);
    expect(onOpenOffer).not.toHaveBeenCalled();
    await fireEvent.press(button());
    expect(await screen.findByText('Exam gloves')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/Some stores couldn't be searched/)).toBeNull());
    expect(searchMock).toHaveBeenCalledTimes(2);
    expect(onOpenOffer).not.toHaveBeenCalled();
  },
);

it("shows the server's reason when a search is refused, and searches again on request", async () => {
  searchMock
    .mockRejectedValueOnce({
      kind: 'locked',
      status: 402,
      message: 'Your AI credit is used up for this month.',
    })
    .mockResolvedValueOnce(results);
  await renderSearch();

  const button = () =>
    screen.getByRole('button', { name: 'Search other stores for "nitrile gloves"' });
  await fireEvent.press(button());
  expect(await screen.findByText('Your AI credit is used up for this month.')).toBeTruthy();
  expect(screen.getByText("Search didn't finish")).toBeTruthy();

  await fireEvent.press(button());
  expect(await screen.findByText('Exam gloves')).toBeTruthy();
  expect(screen.queryByText("Search didn't finish")).toBeNull();
});

it('keeps results labelled with the words they were searched for', async () => {
  searchMock.mockResolvedValue(results);
  const view = await renderSearch();

  await fireEvent.press(
    screen.getByRole('button', { name: 'Search other stores for "nitrile gloves"' }),
  );
  await screen.findByText('Exam gloves');
  await view.rerender(<StoreSearch onOpenOffer={jest.fn()} query="vinyl gloves" />);

  expect(screen.getByText('Results for "nitrile gloves"')).toBeTruthy();
  expect(
    screen.getByRole('button', { name: 'Search other stores for "vinyl gloves"' }),
  ).toBeTruthy();
});

it('explains when a store page cannot open', async () => {
  searchMock.mockResolvedValue(results);
  const onOpenOffer = jest.fn().mockRejectedValue(new Error('Browser unavailable'));
  await renderSearch({ onOpenOffer });

  await fireEvent.press(
    screen.getByRole('button', { name: 'Search other stores for "nitrile gloves"' }),
  );
  await fireEvent.press(await screen.findByRole('button', { name: 'View at Amazon' }));
  expect(await screen.findByText('Store page could not open')).toBeTruthy();
  expect(screen.getByText('Browser unavailable')).toBeTruthy();
});

async function renderSearch({
  onOpenOffer = jest.fn().mockResolvedValue(undefined),
  query = 'nitrile gloves',
  resultsCaption,
}: Readonly<{
  onOpenOffer?: (url: string) => Promise<void>;
  query?: string;
  resultsCaption?: string;
}> = {}) {
  // A finished mutation otherwise waits five minutes to be collected, and that
  // timer alone keeps Jest from exiting.
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { gcTime: Infinity, retry: false } },
  });
  queryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  return await render(
    <StoreSearch onOpenOffer={onOpenOffer} query={query} resultsCaption={resultsCaption} />,
    { wrapper: Wrapper },
  );
}
