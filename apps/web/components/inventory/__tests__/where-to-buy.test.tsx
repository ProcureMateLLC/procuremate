import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import type { WatchedStore, WatchedStoresView } from '@/lib/pricing/watched-stores-load';
import { WhereToBuy } from '../where-to-buy';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const ITEM = '11111111-1111-4111-8111-111111111111';
const ULINE = '22222222-2222-4222-8222-222222222222';
const STAPLES = '33333333-3333-4333-8333-333333333333';
const HIDDEN = '44444444-4444-4444-8444-444444444444';

function store(over: Partial<WatchedStore> & Pick<WatchedStore, 'vendorId' | 'vendorName'>) {
  return {
    priceId: `p-${over.vendorId}`,
    verifyBeforeOrdering: false,
    unitPrice: 0.2,
    packSize: 100,
    shipping: 5,
    packTotal: 25,
    sourceUrl: `https://${over.vendorName.toLowerCase()}.example/p/gloves`,
    removable: true,
    watching: false,
    freshness: {
      tier: 'fresh',
      label: 'Checked 3 days ago',
      detail: null,
      failureReason: null,
      ageDays: 3,
    },
    ...over,
  } satisfies WatchedStore;
}

const uline = store({ vendorId: ULINE, vendorName: 'Uline', watching: true });
const staples = store({
  vendorId: STAPLES,
  vendorName: 'Staples',
  packTotal: 31,
  freshness: {
    tier: 'failed',
    label: 'Last attempt failed · price is 9 days old',
    detail: "The store didn't show a price for this product.",
    failureReason: 'not_found',
    ageDays: 9,
  },
});

function view(over: Partial<WatchedStoresView> = {}): WatchedStoresView {
  return {
    stores: [uline, staples],
    hiddenWatchedVendorIds: [HIDDEN],
    checkCostMicros: 31_400,
    ...over,
  };
}

function renderWhereToBuy(
  props: Partial<{ view: WatchedStoresView | 'unavailable'; canManage: boolean }> = {},
) {
  return render(
    <WhereToBuy
      itemId={ITEM}
      productName="Nitrile gloves"
      view={props.view ?? view()}
      canManage={props.canManage ?? true}
      restockEnabled
    />,
  );
}

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  refresh.mockClear();
  fetchMock = vi.fn(() =>
    Promise.resolve({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: { watchedVendorIds: [] } }),
    }),
  );
  globalThis.fetch = fetchMock as never;
});
afterEach(cleanup);

const saveButton = () => screen.getByRole('button', { name: /save watched stores/i });

describe('<WhereToBuy> — what each store shows', () => {
  it('lists every store with its price date, and why a failed check failed', () => {
    renderWhereToBuy();
    expect(screen.getByText('Where to buy')).toBeTruthy();
    expect(screen.getByText('2 stores')).toBeTruthy();
    expect(screen.getByText('Checked 3 days ago')).toBeTruthy();
    expect(screen.getByText('Last attempt failed · price is 9 days old')).toBeTruthy();
    expect(screen.getByText("The store didn't show a price for this product.")).toBeTruthy();
    expect(screen.getByText('$25.00')).toBeTruthy();
    expect(screen.getByText('BEST')).toBeTruthy();
  });

  it('offers to add credit when a check was skipped for lack of it', () => {
    const skipped = store({
      vendorId: STAPLES,
      vendorName: 'Staples',
      freshness: {
        tier: 'failed',
        label: 'Last attempt failed · price is 9 days old',
        detail: 'Skipped because your AI credit ran out.',
        failureReason: 'credit_exhausted',
        ageDays: 9,
      },
    });
    renderWhereToBuy({ view: view({ stores: [skipped] }) });
    expect(screen.getByRole('link', { name: 'Add AI credit' }).getAttribute('href')).toBe(
      '/settings/ai-usage',
    );
    cleanup();
    renderWhereToBuy({ view: view({ stores: [skipped] }), canManage: false });
    expect(screen.queryByRole('link', { name: 'Add AI credit' })).toBeNull();
  });

  it("offers to remove only a price saved on this room's stock row", () => {
    // A store priced in another room is listed for the product, but its price
    // row is not this item's to delete.
    renderWhereToBuy({
      view: view({ stores: [uline, { ...staples, removable: false }] }),
    });
    const remove = (name: string) =>
      within(screen.getByText(name).closest<HTMLElement>('[data-store-row]')!).queryByTitle(
        'Remove price',
      );
    expect(remove('Uline')).not.toBeNull();
    expect(remove('Staples')).toBeNull();
  });

  it('never calls a price "live"', () => {
    const { container } = renderWhereToBuy();
    expect(container.textContent).not.toMatch(/\blive\b/i);
    cleanup();
    const empty = renderWhereToBuy({ view: view({ stores: [] }) });
    expect(empty.container.textContent).not.toMatch(/\blive\b/i);
  });
});

describe('<WhereToBuy> — empty and unavailable', () => {
  it('says there are no prices yet, and where to find some', () => {
    renderWhereToBuy({ view: view({ stores: [], hiddenWatchedVendorIds: [] }) });
    expect(screen.getByText(/No store prices yet\./)).toBeTruthy();
    expect(
      screen
        .getByRole('link', { name: 'Find store prices on the Buy board →' })
        .getAttribute('href'),
    ).toBe('/buy?q=Nitrile%20gloves');
  });

  it('never shows the empty state when the prices could not be read', () => {
    renderWhereToBuy({ view: 'unavailable' });
    expect(screen.getByText("Store prices couldn't load. Refresh to try again.")).toBeTruthy();
    expect(screen.queryByText(/No store prices yet/)).toBeNull();
  });
});

describe('<WhereToBuy> — choosing stores to watch', () => {
  it('shows when checks run and what one costs before anything is turned on', () => {
    const { container } = renderWhereToBuy();
    expect(screen.getByText('Watched stores are checked about once a week.')).toBeTruthy();
    expect(screen.getByText('Each store check uses about $0.03 of your AI credit.')).toBeTruthy();
    // A capped run leaves pairs for next week, so no exact time is promised.
    expect(container.textContent).not.toMatch(/next check/i);
  });

  it.each([
    [null, 'Each store check is one AI price search, paid from your AI credit.'],
    [4_000, 'Each store check uses less than $0.01 of your AI credit.'],
    [31_400, 'Each store check uses about $0.03 of your AI credit.'],
  ])('states the cost of a check (%s micros)', (micros, line) => {
    renderWhereToBuy({ view: view({ checkCostMicros: micros }) });
    expect(screen.getByText(line)).toBeTruthy();
  });

  it('keeps Save disabled until the watched set actually changes', () => {
    renderWhereToBuy();
    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
    const box = screen.getByRole('checkbox', { name: 'Watch Staples' });
    fireEvent.click(box);
    expect((saveButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(box);
    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it('saves the whole set, including stores watched for the product but not shown here', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({ ok: true, data: { watchedVendorIds: [ULINE, STAPLES, HIDDEN] } }),
    });
    renderWhereToBuy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Watch Staples' }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe(`/api/inventory/${ITEM}/watched-stores`);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string)).toEqual({ vendorIds: [ULINE, STAPLES, HIDDEN] });
    expect(await screen.findByText('Watched stores saved.')).toBeTruthy();
    expect(refresh).toHaveBeenCalled();
    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows what the server now watches, not what was asked for', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: { watchedVendorIds: [STAPLES] } }),
    });
    renderWhereToBuy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Watch Staples' }));
    fireEvent.click(saveButton());
    await screen.findByText('Watched stores saved.');
    const box = (name: string) => screen.getByRole<HTMLInputElement>('checkbox', { name });
    expect(box('Watch Uline').checked).toBe(false);
    expect(box('Watch Staples').checked).toBe(true);
  });

  it("shows the server's reason when a save is refused", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: () =>
        Promise.resolve({
          ok: false,
          error: { message: 'Watch at most 20 stores for one product', code: 'invalid' },
        }),
    });
    renderWhereToBuy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Watch Uline' }));
    fireEvent.click(saveButton());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Watch at most 20 stores for one product');
    expect(refresh).not.toHaveBeenCalled();
    // Still changed, so the person can try again.
    expect((saveButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it('says plainly when the save did not reach the server', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    renderWhereToBuy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Watch Uline' }));
    fireEvent.click(saveButton());
    expect((await screen.findByRole('alert')).textContent).toBe("Couldn't save. Try again.");
  });
});

describe('<WhereToBuy> — read-only (staff, or Restock off)', () => {
  it('shows which stores are watched, with no controls', () => {
    renderWhereToBuy({ canManage: false });
    expect(screen.queryAllByRole('checkbox')).toEqual([]);
    expect(screen.queryByRole('button', { name: /save watched stores/i })).toBeNull();
    const ulineRow = screen.getByText('Uline').closest<HTMLElement>('[data-store-row]')!;
    expect(within(ulineRow).getByText('Watching')).toBeTruthy();
    const staplesRow = screen.getByText('Staples').closest<HTMLElement>('[data-store-row]')!;
    expect(within(staplesRow).queryByText('Watching')).toBeNull();
    expect(screen.getByText('Watched stores are checked about once a week.')).toBeTruthy();
  });

  it('leaves out the schedule when nothing is watched', () => {
    renderWhereToBuy({
      canManage: false,
      view: view({ stores: [{ ...uline, watching: false }, staples], hiddenWatchedVendorIds: [] }),
    });
    expect(screen.queryByText(/Watched stores are checked/)).toBeNull();
  });
});
