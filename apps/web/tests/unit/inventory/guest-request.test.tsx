import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { GuestRequest } from '@/app/r/[token]/guest-request';

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as never;
});

const okJson = (data: unknown) => ({ ok: true, json: () => Promise.resolve({ ok: true, data }) });
const failJson = (message: string) => ({
  ok: false,
  json: () => Promise.resolve({ ok: false, error: { message } }),
});

const OPTIONS = {
  items: [
    { productKey: 'soap', productName: 'Hand Soap' },
    { productKey: 'gloves', productName: 'Nitrile Gloves' },
  ],
};

const REMEMBERED = {
  items: [
    { productKey: 'soap', productName: 'Hand Soap', suggested: { quantity: 12, basis: 'usual' } },
    {
      productKey: 'gloves',
      productName: 'Nitrile Gloves',
      suggested: { quantity: 7, basis: 'last' },
    },
  ],
};

/** One habit, two strangers — exercises the plural "N more items" line. */
const THREE = {
  items: [
    { productKey: 'soap', productName: 'Hand Soap', suggested: { quantity: 12, basis: 'usual' } },
    { productKey: 'gloves', productName: 'Nitrile Gloves' },
    { productKey: 'wipes', productName: 'Surface Wipes' },
  ],
};

const room = { id: 'r-1', name: 'Supply Room' };

const loadThen = (postBody: unknown = { requested: 1, failed: 0 }, list: unknown = OPTIONS) =>
  fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
    Promise.resolve(init?.method ? okJson(postBody) : okJson(list)),
  );

const renderFlow = (onDone = vi.fn(), onAddStock = vi.fn(), onBack = vi.fn()) => {
  render(
    <GuestRequest
      room={room}
      submitterName="Maria"
      onDone={onDone}
      onBack={onBack}
      onAddStock={onAddStock}
    />,
  );
  return { onDone, onAddStock, onBack };
};

/** The search / new-item box. */
const search = (q: string) =>
  fireEvent.change(screen.getByRole('textbox', { name: /search what you can ask for/i }), {
    target: { value: q },
  });
/** Add a catalog item by clicking its "+" add row. */
const addCatalog = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));
/** The submit button — "Ask" or "Ask · N items", never "Ask for '…'". */
const askBtn = () => screen.getByRole('button', { name: /^ask( ·|$)/i });
/** A basket line's quantity box. */
const qtyBox = (name: RegExp) => screen.getByRole('textbox', { name });
const readPostBody = () => {
  const post = fetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method);
  return JSON.parse((post![1] as RequestInit).body as string) as {
    items: { productKey: string | null; productName: string; quantity: number }[];
  };
};
const waitForList = () =>
  waitFor(() => expect(screen.getByRole('button', { name: /hand soap/i })).toBeTruthy());

describe('<GuestRequest> (PM-340 / PM-365 / PM-366)', () => {
  it('leads with what the room normally stocks — add, then ask', async () => {
    loadThen();
    const { onDone } = renderFlow();

    await waitForList();
    addCatalog(/hand soap/i);
    fireEvent.click(askBtn());

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    const body = readPostBody();
    // Room + requester come from the grant server-side — never sent from here.
    expect(body.items).toEqual([{ productKey: 'soap', productName: 'Hand Soap', quantity: 1 }]);
  });

  it('defaults to one when there is no history to go on', async () => {
    loadThen();
    renderFlow();

    await waitForList();
    addCatalog(/hand soap/i);
    expect(qtyBox(/how many hand soap/i)).toHaveProperty('value', '1');
  });

  it('cannot submit an empty basket', async () => {
    loadThen();
    renderFlow();

    await waitForList();
    expect(askBtn()).toHaveProperty('disabled', true);
  });

  it('sends the quantity the asker typed', async () => {
    loadThen();
    renderFlow();

    await waitForList();
    addCatalog(/hand soap/i);
    fireEvent.change(qtyBox(/how many hand soap/i), { target: { value: '12' } });
    fireEvent.click(askBtn());

    await waitFor(() => expect(readPostBody().items[0]!.quantity).toBe(12));
  });

  it('disables Ask and explains when a line quantity is cleared to zero', async () => {
    // A cleared quantity stays in the basket (only the stepper removes at 0), so
    // without a guard Ask would submit and the server's min(1) 422s the whole basket.
    loadThen();
    renderFlow();

    await waitForList();
    addCatalog(/hand soap/i);
    fireEvent.change(qtyBox(/how many hand soap/i), { target: { value: '0' } });

    expect(askBtn()).toHaveProperty('disabled', true);
    expect(screen.getByText(/enter how many of hand soap/i)).toBeTruthy();
  });

  it('tells the guest when part of the basket did not send, and clears it (no false success)', async () => {
    // The route is lenient: some lines can land while others are dropped. The guest
    // must not be taken to the done screen as if everything went through.
    loadThen({ requested: 1, failed: 1 });
    const { onDone } = renderFlow();

    await waitForList();
    addCatalog(/hand soap/i);
    search('nitrile');
    addCatalog(/nitrile gloves/i);
    fireEvent.click(askBtn());

    await waitFor(() => expect(screen.getByText(/couldn.t be sent/i)).toBeTruthy());
    expect(onDone).not.toHaveBeenCalled();
    // Basket was cleared so a retry can't double-send the ask that DID land.
    expect(screen.queryByRole('textbox', { name: /how many/i })).toBeNull();
  });

  // ── PM-365: the "+" builds a multi-item basket, it does not replace ──────────
  it('builds a multi-item request — every "+" stays in the draft (PM-365)', async () => {
    loadThen();
    renderFlow();

    await waitForList();
    addCatalog(/hand soap/i); // A
    search('nitrile');
    addCatalog(/nitrile gloves/i); // B — B must NOT replace A
    search('');

    // Both are in the basket.
    expect(qtyBox(/how many hand soap/i)).toBeTruthy();
    expect(qtyBox(/how many nitrile gloves/i)).toBeTruthy();

    fireEvent.click(askBtn());
    await waitFor(() => expect(readPostBody().items).toHaveLength(2));
    const body = readPostBody();
    expect(body.items).toContainEqual({
      productKey: 'soap',
      productName: 'Hand Soap',
      quantity: 1,
    });
    expect(body.items).toContainEqual({
      productKey: 'gloves',
      productName: 'Nitrile Gloves',
      quantity: 1,
    });
  });

  it('removing one line does not clear the rest (PM-365)', async () => {
    loadThen();
    renderFlow();

    await waitForList();
    addCatalog(/hand soap/i);
    search('nitrile');
    addCatalog(/nitrile gloves/i);
    search('');

    fireEvent.click(screen.getByRole('button', { name: /remove hand soap/i }));

    expect(screen.queryByRole('textbox', { name: /how many hand soap/i })).toBeNull();
    expect(qtyBox(/how many nitrile gloves/i)).toBeTruthy();
  });

  it('the button counts a multi-item basket', async () => {
    loadThen();
    renderFlow();

    await waitForList();
    addCatalog(/hand soap/i);
    search('nitrile');
    addCatalog(/nitrile gloves/i);

    expect(screen.getByRole('button', { name: /ask · 2 items/i })).toBeTruthy();
  });

  // ── PM-366: request an item the org doesn't track yet ───────────────────────
  it('offers "Ask for <typed name>" when the search finds no match (PM-366)', async () => {
    loadThen();
    renderFlow();

    await waitForList();
    search('Elbow crutches');
    expect(screen.getByRole('button', { name: /ask for “elbow crutches”/i })).toBeTruthy();
    expect(screen.queryByText(/nothing matches/i)).toBeNull();
  });

  it('adds a freeform line and sends it with a null productKey (PM-366)', async () => {
    loadThen();
    const { onDone } = renderFlow();

    await waitForList();
    search('Elbow crutches');
    fireEvent.click(screen.getByRole('button', { name: /ask for “elbow crutches”/i }));

    // The freeform line is in the basket, flagged as a new item.
    expect(qtyBox(/how many elbow crutches/i)).toBeTruthy();
    expect(screen.getByText(/new item/i)).toBeTruthy();

    fireEvent.click(askBtn());
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(readPostBody().items).toEqual([
      { productKey: null, productName: 'Elbow crutches', quantity: 1 },
    ]);
  });

  it('carries a catalog line and a freeform line together (PM-365 + PM-366)', async () => {
    loadThen();
    renderFlow();

    await waitForList();
    addCatalog(/hand soap/i);
    search('Elbow crutches');
    fireEvent.click(screen.getByRole('button', { name: /ask for “elbow crutches”/i }));

    fireEvent.click(askBtn());
    await waitFor(() => expect(readPostBody().items).toHaveLength(2));
    const body = readPostBody();
    expect(body.items).toContainEqual({
      productKey: 'soap',
      productName: 'Hand Soap',
      quantity: 1,
    });
    expect(body.items).toContainEqual({
      productKey: null,
      productName: 'Elbow crutches',
      quantity: 1,
    });
  });

  it('lets a guest ask for a new item even when the room stocks nothing (PM-366)', async () => {
    loadThen({ requested: 1, failed: 0 }, { items: [] });
    const { onDone } = renderFlow();

    await waitFor(() => expect(screen.getByText(/nothing set up/i)).toBeTruthy());
    search('Elbow crutches');
    fireEvent.click(screen.getByRole('button', { name: /ask for “elbow crutches”/i }));
    fireEvent.click(askBtn());

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(readPostBody().items).toEqual([
      { productKey: null, productName: 'Elbow crutches', quantity: 1 },
    ]);
  });

  // ── errors, memory, and the neighbouring flows ──────────────────────────────
  it('shows the failure instead of pretending the ask landed', async () => {
    // Load succeeds; the POST fails.
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(init?.method ? failJson('Could not send that ask.') : okJson(OPTIONS)),
    );
    const { onDone } = renderFlow();

    await waitForList();
    addCatalog(/hand soap/i);
    fireEvent.click(askBtn());

    await waitFor(() => expect(screen.getByText(/could not send that ask/i)).toBeTruthy());
    expect(onDone).not.toHaveBeenCalled();
  });

  it('surfaces a load failure rather than showing an empty room', async () => {
    fetchMock.mockResolvedValue(failJson('Could not load this room.'));
    renderFlow();
    await waitFor(() => expect(screen.getByText(/could not load this room/i)).toBeTruthy());
  });

  it('remembers what this room usually gets, so nobody has to', async () => {
    loadThen({ requested: 1, failed: 0 }, REMEMBERED);
    renderFlow();

    await waitForList();
    addCatalog(/hand soap/i);
    expect(qtyBox(/how many hand soap/i)).toHaveProperty('value', '12');
  });

  it('leads with what this room usually asks for, not the whole catalog', async () => {
    loadThen({ requested: 1, failed: 0 }, REMEMBERED);
    renderFlow();

    // Hand Soap is a habit; Nitrile Gloves was seen once — only the habit leads.
    await waitForList();
    expect(screen.queryByRole('button', { name: /nitrile/i })).toBeNull();
  });

  it('says how much is behind the search box, so nothing looks missing', async () => {
    loadThen({ requested: 1, failed: 0 }, REMEMBERED);
    renderFlow();
    await waitFor(() => expect(screen.getByText(/1 more item/i)).toBeTruthy());
  });

  it('counts the hidden items in the plural', async () => {
    loadThen({ requested: 1, failed: 0 }, THREE);
    renderFlow();
    await waitFor(() => expect(screen.getByText(/2 more items/i)).toBeTruthy());
  });

  it('search reaches everything the usuals hid, ignoring case and matching mid-word', async () => {
    loadThen({ requested: 1, failed: 0 }, REMEMBERED);
    renderFlow();

    await waitForList();
    search('GLOV');
    expect(screen.getByRole('button', { name: /nitrile gloves/i })).toBeTruthy();
  });

  it('offers Add new stock without walking back through the menu', async () => {
    loadThen({ requested: 1, failed: 0 }, REMEMBERED);
    const { onAddStock } = renderFlow();

    await waitForList();
    fireEvent.click(screen.getByRole('button', { name: /add new stock/i }));
    expect(onAddStock).toHaveBeenCalledTimes(1);
  });

  it('says who the ask is coming from', async () => {
    loadThen({ requested: 1, failed: 0 }, OPTIONS);
    renderFlow();
    await waitFor(() => expect(screen.getByText(/Maria/)).toBeTruthy());
  });

  it('the named back control goes back', async () => {
    loadThen({ requested: 1, failed: 0 }, REMEMBERED);
    const { onBack } = renderFlow();

    await waitForList();
    fireEvent.click(screen.getByRole('button', { name: 'Supply Room' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('bounds both requests so a dead connection cannot hang the screen', async () => {
    loadThen({ requested: 1, failed: 0 }, REMEMBERED);
    renderFlow();

    await waitForList();
    addCatalog(/hand soap/i);
    fireEvent.click(askBtn());

    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(1));
    for (const call of fetchMock.mock.calls) {
      expect((call[1] as RequestInit | undefined)?.signal).toBeTruthy();
    }
  });

  it('re-adding an already-basketed item does not duplicate the row', async () => {
    loadThen({ requested: 1, failed: 0 }, REMEMBERED);
    renderFlow();

    await waitForList();
    addCatalog(/hand soap/i);
    // The add row is gone (it's a stepper now), so there's no way to double-add — and
    // exactly one quantity box exists for it.
    expect(screen.queryAllByRole('textbox', { name: /how many hand soap/i })).toHaveLength(1);
  });
});
