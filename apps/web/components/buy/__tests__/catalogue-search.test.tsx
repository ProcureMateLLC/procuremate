import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { CatalogueSearch } from '../catalogue-search';

const fetchMock = vi.fn();
const selectionRequest = () => {
  const call = fetchMock.mock.calls[1] as [string, RequestInit] | undefined;
  if (typeof call?.[1].body !== 'string') throw new Error('Expected a JSON selection request');
  return JSON.parse(call[1].body) as { selectedProduct: Record<string, unknown> };
};
beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as never;
});

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
  ok: status < 400,
  status,
  headers: new Headers(headers),
  json: () => Promise.resolve(body),
});

const OFFER = {
  title: 'Acme gauze pads, sterile, pack of 100',
  brand: 'Acme',
  imageUrl: null,
  retailer: 'amazon',
  retailerLabel: 'Amazon',
  packPrice: 12.5,
  unitPrice: 0.125,
  packSize: 100,
  shipping: 0,
  productUrl: 'https://www.amazon.com/dp/B000',
};

describe('<CatalogueSearch>', () => {
  it('discovery refuses unknown packs before any inventory or listing write', async () => {
    fetchMock.mockResolvedValueOnce(
      json(200, {
        ok: true,
        data: { offers: [{ ...OFFER, packSize: null }], searchedRetailers: 1 },
      }),
    );
    const onAdded = vi.fn();
    render(<CatalogueSearch query="Exact cable variant" onAdded={onAdded} requireKnownPack />);
    await userEvent.click(screen.getByRole('button', { name: /^Search stores/ }));
    expect(
      await screen.findByRole('button', { name: 'Verify pack size before adding' }),
    ).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Verify pack size before adding' }));
    expect(screen.getByLabelText('Units in one purchase')).toHaveValue(null);
    expect(screen.getByRole('button', { name: 'Confirm product and add' })).toBeDisabled();
    expect(screen.getByText(/per purchase · pack size unknown/)).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onAdded).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    'shows partial coverage with offers=%s and only retries on request',
    async (hasOffers) => {
      fetchMock
        .mockResolvedValueOnce(
          json(
            200,
            {
              ok: true,
              data: { query: 'gauze', offers: hasOffers ? [OFFER] : [], searchedRetailers: 1 },
            },
            { 'X-ProcureMate-Search-Status': 'partial' },
          ),
        )
        .mockResolvedValueOnce(
          json(
            200,
            {
              ok: true,
              data: { query: 'gauze', offers: [OFFER], searchedRetailers: 3 },
            },
            { 'X-ProcureMate-Search-Status': 'complete' },
          ),
        );
      const onAdded = vi.fn();
      render(<CatalogueSearch query="gauze" onAdded={onAdded} />);
      await userEvent.click(screen.getByRole('button', { name: /^Search stores/ }));
      expect(await screen.findByText(/Some stores couldn't be searched/)).toHaveTextContent(
        'Results from 1 store.',
      );
      expect(screen.queryAllByRole('button', { name: 'Add to cart' })).toHaveLength(
        hasOffers ? 1 : 0,
      );
      expect(screen.queryByText(/No buyable match for/)).not.toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onAdded).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await screen.findByRole('button', { name: 'Add to cart' });
      expect(screen.queryByText(/Some stores couldn't be searched/)).not.toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls.every(([url]) => url === '/api/buy/product-search')).toBe(true);
      expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ body: JSON.stringify({ q: 'gauze' }) });
      expect(onAdded).not.toHaveBeenCalled();
    },
  );

  it('preserves the query through provider failure and retry without adding to the cart', async () => {
    fetchMock
      .mockResolvedValueOnce(
        json(503, {
          ok: false,
          error: {
            code: 'provider_unavailable',
            message: 'Store search is unavailable right now. Please try again.',
          },
        }),
      )
      .mockResolvedValueOnce(
        json(200, { ok: true, data: { offers: [OFFER], searchedRetailers: 3 } }),
      );
    const onAdded = vi.fn();
    render(<CatalogueSearch query="gauze pads" onAdded={onAdded} />);
    await userEvent.click(screen.getByRole('button', { name: /^Search stores/ }));
    await screen.findByText('Store search is unavailable right now. Please try again.');
    expect(screen.queryByText(/No buyable match/)).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('button', { name: 'Add to cart' });
    expect(fetchMock.mock.calls.map(([, init]) => (init as RequestInit).body)).toEqual([
      JSON.stringify({ q: 'gauze pads' }),
      JSON.stringify({ q: 'gauze pads' }),
    ]);
    expect(onAdded).not.toHaveBeenCalled();
  });

  it('does not search on query changes, and autostarts once in StrictMode', async () => {
    fetchMock.mockResolvedValue(json(200, { ok: true, data: { offers: [] } }));
    const view = render(<CatalogueSearch query="gau" onAdded={vi.fn()} />);
    view.rerender(<CatalogueSearch query="gauze" onAdded={vi.fn()} />);
    expect(fetchMock).not.toHaveBeenCalled();
    view.unmount();
    render(
      <StrictMode>
        <CatalogueSearch query="gauze" autoStart onAdded={vi.fn()} />
      </StrictMode>,
    );
    await screen.findByText(/No buyable match/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not spend a metered call until the user asks', () => {
    render(<CatalogueSearch query="gauze pads" onAdded={vi.fn()} />);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /^Search stores/ })).toBeInTheDocument();
  });

  it('searches once on click and lists what can actually be bought', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { ok: true, data: { offers: [OFFER] } }));
    render(<CatalogueSearch query="gauze pads" onAdded={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /^Search stores/ }));

    await waitFor(() => expect(screen.getByText(/From other stores/)).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/buy/product-search');
    expect(screen.getByText('$12.50 per pack')).toBeInTheDocument();
    expect(screen.getByText(/Amazon · pack of 100/)).toBeInTheDocument();
    expect(screen.getByText('Not stocked')).toBeInTheDocument();
  });

  it('shows the store’s own pack price, not one rebuilt from the rounded unit price', async () => {
    const box = { ...OFFER, packPrice: 44.5, unitPrice: 0.04, packSize: 1000 };
    fetchMock.mockResolvedValueOnce(json(200, { ok: true, data: { offers: [box] } }));
    render(<CatalogueSearch query="gloves" onAdded={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /^Search stores/ }));

    await waitFor(() => expect(screen.getByText('$44.50 per pack')).toBeInTheDocument());
  });

  it('says plainly when nothing buyable came back', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { ok: true, data: { offers: [] } }));
    render(<CatalogueSearch query="zzzz" onAdded={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /^Search stores/ }));
    await waitFor(() => expect(screen.getByText(/No buyable match for/)).toBeInTheDocument());
  });

  it('surfaces the server’s own refusal and offers a retry', async () => {
    fetchMock.mockResolvedValueOnce(
      json(402, { ok: false, error: { message: 'Your AI credit is used up.' } }),
    );
    render(<CatalogueSearch query="gauze" onAdded={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /^Search stores/ }));
    await waitFor(() => expect(screen.getByText('Your AI credit is used up.')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('does not leave the user staring at a spinner when the network fails', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    render(<CatalogueSearch query="gauze" onAdded={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /^Search stores/ }));
    await waitFor(() =>
      expect(screen.getByText(/Could not reach ProcureMate/)).toBeInTheDocument(),
    );
  });

  it('persists the chosen title, brand, source and units through the ordinary inventory endpoint', async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, { ok: true, data: { offers: [OFFER] } }))
      .mockResolvedValueOnce(
        json(201, {
          ok: true,
          data: {
            id: 'new-item-1',
            display_name: OFFER.title,
            vendorId: 'v-amazon',
            vendorName: 'Amazon',
          },
        }),
      );
    const onAdded = vi.fn();
    render(<CatalogueSearch query="gauze pads" onAdded={onAdded} />);
    await userEvent.click(screen.getByRole('button', { name: /^Search stores/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Add to cart' }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Confirm product and add' }));
    await waitFor(() => expect(onAdded).toHaveBeenCalled());
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/inventory');
    expect(selectionRequest()).toEqual({
      selectedProduct: {
        title: OFFER.title,
        brand: OFFER.brand,
        productUrl: OFFER.productUrl,
        packPrice: 12.5,
        packSize: 100,
        shipping: 0,
        unit: 'each',
        targetItemId: null,
        confirmExisting: false,
        imageUrl: OFFER.imageUrl,
      },
    });
    expect(onAdded).toHaveBeenCalledWith({
      inventoryItemId: 'new-item-1',
      displayName: OFFER.title,
      offer: OFFER,
      vendorId: 'v-amazon',
      vendorName: 'Amazon',
    });
  });

  it('requires exact-match confirmation and preserves the server-returned customer label', async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, { ok: true, data: { offers: [OFFER] } }))
      .mockResolvedValueOnce(
        json(201, {
          ok: true,
          data: {
            id: 'item-7',
            display_name: 'My corrected label',
            vendorId: 'v',
            vendorName: 'Amazon',
          },
        }),
      );
    const onAdded = vi.fn();
    render(
      <CatalogueSearch
        query="gauze"
        target={{ itemId: 'item-7', displayName: 'Gauze pads', unit: 'each' }}
        onAdded={onAdded}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: /^Search stores/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Add to cart' }));
    expect(screen.getByRole('button', { name: 'Confirm product and add' })).toBeDisabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm product and add' }));
    await waitFor(() =>
      expect(onAdded).toHaveBeenCalledWith(
        expect.objectContaining({ inventoryItemId: 'item-7', displayName: 'My corrected label' }),
      ),
    );
    expect(selectionRequest().selectedProduct).toMatchObject({
      targetItemId: 'item-7',
      confirmExisting: true,
    });
  });

  it('keeps the external-store alternative and does not stage an unpersisted identity on failure', async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, { ok: true, data: { offers: [OFFER] } }))
      .mockResolvedValueOnce(
        json(409, { ok: false, error: { message: 'Review the exact variant.' } }),
      );
    const onAdded = vi.fn();
    render(<CatalogueSearch query="gauze" onAdded={onAdded} />);
    await userEvent.click(screen.getByRole('button', { name: /^Search stores/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Add to cart' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm product and add' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Review the exact variant.');
    expect(screen.getByRole('link', { name: 'View at the store' })).toHaveAttribute(
      'href',
      OFFER.productUrl,
    );
    expect(onAdded).not.toHaveBeenCalled();
  });

  it('can track a different variant instead of merging into a search match', async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, { ok: true, data: { offers: [OFFER] } }))
      .mockResolvedValueOnce(
        json(201, {
          ok: true,
          data: {
            id: 'new-item-2',
            display_name: OFFER.title,
            vendorId: 'v',
            vendorName: 'Amazon',
          },
        }),
      );
    const onAdded = vi.fn();
    render(
      <CatalogueSearch
        query="gauze"
        target={{ itemId: 'item-7', displayName: 'Gauze pads' }}
        onAdded={onAdded}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: /^Search stores/ }));
    await userEvent.click(await screen.findByRole('button', { name: /Track as a new item/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Add to cart' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm product and add' }));
    await waitFor(() =>
      expect(onAdded).toHaveBeenCalledWith(
        expect.objectContaining({ inventoryItemId: 'new-item-2', displayName: OFFER.title }),
      ),
    );
    expect(selectionRequest().selectedProduct.targetItemId).toBeNull();
  });

  it('searches exactly once on open when the person already asked from a card', async () => {
    fetchMock.mockResolvedValue(json(200, { ok: true, data: { offers: [OFFER] } }));
    const { rerender } = render(
      <CatalogueSearch
        query="Gauze pads"
        target={{ itemId: 'item-7', displayName: 'Gauze pads' }}
        autoStart
        onAdded={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText('Prices for Gauze pads')).toBeInTheDocument());
    rerender(
      <CatalogueSearch
        query="Gauze pads"
        target={{ itemId: 'item-7', displayName: 'Gauze pads' }}
        autoStart
        onAdded={vi.fn()}
      />,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports a failed row creation instead of silently adding nothing', async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, { ok: true, data: { offers: [OFFER] } }))
      .mockResolvedValueOnce(json(500, { ok: false, error: { message: 'Could not save.' } }));
    const onAdded = vi.fn();
    render(<CatalogueSearch query="gauze pads" onAdded={onAdded} />);
    await userEvent.click(screen.getByRole('button', { name: /^Search stores/ }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Add to cart' })).toBeInTheDocument(),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Add to cart' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm product and add' }));

    await waitFor(() => expect(screen.getByText('Could not save.')).toBeInTheDocument());
    expect(onAdded).not.toHaveBeenCalled();
  });
});
