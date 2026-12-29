import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { GuestConsume } from '@/app/r/[token]/guest-consume';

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

const STOCK = {
  items: [
    { itemId: 'i-1', displayName: 'Hand Soap', quantityOnHand: 8, unit: 'bottles', usual: true },
    { itemId: 'i-2', displayName: 'Nitrile Gloves', quantityOnHand: 40, unit: null, usual: false },
  ],
};

const room = { id: 'r-1', name: 'Supply Room' };

const renderFlow = (onDone = vi.fn(), onBack = vi.fn()) => {
  render(<GuestConsume room={room} submitterName="Maria" onDone={onDone} onBack={onBack} />);
  return { onDone, onBack };
};

/** GET is the call with no method; the POST commit carries one. */
const isPost = (c: unknown[]) => (c[1] as RequestInit | undefined)?.method === 'POST';

/** The per-row stepper controls, told apart from each other and the search box. */
const plus = (name: RegExp | string) =>
  screen.getByRole('button', { name: new RegExp(`take one more ${name as string}`, 'i') });
const minus = (name: RegExp | string) =>
  screen.getByRole('button', { name: new RegExp(`take one fewer ${name as string}`, 'i') });
const qtyOf = (name: RegExp | string) =>
  screen.getByRole('textbox', { name: new RegExp(`how many ${name as string} taken`, 'i') });

describe('<GuestConsume> (PM-341)', () => {
  it('lists what is on the shelf', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(init?.method ? okJson({ deducted: 1 }) : okJson(STOCK)),
    );
    renderFlow();

    await waitFor(() => expect(screen.getByText('Hand Soap')).toBeTruthy());
    expect(screen.getByText('Nitrile Gloves')).toBeTruthy();
  });

  // The regression this file was written for: a failed load and an empty room
  // both end at items === [], but only one of them is the guest's problem.
  it('a broken load says so instead of claiming the room is empty', async () => {
    fetchMock.mockResolvedValue(failJson('Could not load this room. Rescan the code.'));
    renderFlow();

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByText(/could not load this room/i)).toBeTruthy();
    // The calm, wrong answer must NOT appear — it sends someone away believing
    // the shelf is bare when nothing was ever read.
    expect(screen.queryByText(/nothing in Supply Room to take yet/i)).toBeNull();
  });

  it('a genuinely empty room still reads as empty, not as an error', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(init?.method ? okJson({}) : okJson({ items: [] })),
    );
    renderFlow();

    await waitFor(() =>
      expect(screen.getByText(/nothing in Supply Room to take yet/i)).toBeTruthy(),
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a network failure on load is surfaced, not swallowed', async () => {
    fetchMock.mockRejectedValue(new Error('network down'));
    renderFlow();

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.queryByText(/nothing in Supply Room to take yet/i)).toBeNull();
  });

  it('bounds its requests so a dead connection cannot hang the screen', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(init?.method ? okJson({ deducted: 1 }) : okJson(STOCK)),
    );
    renderFlow();

    await waitFor(() => expect(screen.getByText('Hand Soap')).toBeTruthy());
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit | undefined)?.signal).toBeTruthy();
  });

  it('counts up as you tap, and draws the shelf down', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(init?.method ? okJson({ deducted: 2 }) : okJson(STOCK)),
    );
    renderFlow();

    await waitFor(() => expect(screen.getByText('Hand Soap')).toBeTruthy());
    fireEvent.click(plus('hand soap'));
    fireEvent.click(plus('hand soap'));

    // Two taps counted (shown in the row's field), and the shelf shows 8 - 2.
    expect(qtyOf('hand soap')).toHaveProperty('value', '2');
    expect(screen.getByText(/^6 bottles$/)).toBeTruthy();
  });

  it('records the amount typed straight into the field, not just taps', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(init?.method ? okJson({ deducted: 3 }) : okJson(STOCK)),
    );
    renderFlow();

    await waitFor(() => expect(screen.getByText('Hand Soap')).toBeTruthy());
    // Set 3 at once — the whole point of a typable field.
    fireEvent.change(qtyOf('hand soap'), { target: { value: '3' } });
    expect(qtyOf('hand soap')).toHaveProperty('value', '3');
    expect(screen.getByText(/^5 bottles$/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^done$/i }));
    await waitFor(() => expect(fetchMock.mock.calls.some(isPost)).toBe(true));
    const post = fetchMock.mock.calls.find(isPost)!;
    expect(JSON.parse((post[1] as RequestInit).body as string)).toEqual({
      itemId: 'i-1',
      quantity: 3,
    });
  });

  it('minus walks the count back within the Undo window', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(init?.method ? okJson({ deducted: 1 }) : okJson(STOCK)),
    );
    renderFlow();

    await waitFor(() => expect(screen.getByText('Hand Soap')).toBeTruthy());
    fireEvent.click(plus('hand soap'));
    fireEvent.click(plus('hand soap'));
    fireEvent.click(minus('hand soap'));

    // Back to 1, and the shelf reflects only the one still counted.
    expect(qtyOf('hand soap')).toHaveProperty('value', '1');
    expect(screen.getByText(/^7 bottles$/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^done$/i }));
    await waitFor(() => expect(fetchMock.mock.calls.some(isPost)).toBe(true));
    const post = fetchMock.mock.calls.find(isPost)!;
    expect(JSON.parse((post[1] as RequestInit).body as string).quantity).toBe(1);
  });

  it('a row rests empty until it is touched', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(init?.method ? okJson({ deducted: 1 }) : okJson(STOCK)),
    );
    renderFlow();

    await waitFor(() => expect(screen.getByText('Hand Soap')).toBeTruthy());
    // Nothing taken → nothing shown, and − has nothing to walk back.
    expect(qtyOf('hand soap')).toHaveProperty('value', '');
    expect(minus('hand soap')).toHaveProperty('disabled', true);
  });

  it('search narrows the shelf', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(init?.method ? okJson({ deducted: 1 }) : okJson(STOCK)),
    );
    renderFlow();

    await waitFor(() => expect(screen.getByText('Hand Soap')).toBeTruthy());
    fireEvent.change(screen.getByRole('textbox', { name: /search items/i }), {
      target: { value: 'nitrile' },
    });

    expect(screen.getByText('Nitrile Gloves')).toBeTruthy();
    expect(screen.queryByText('Hand Soap')).toBeNull();
  });

  it('a failed commit puts the count back rather than keeping a number it never recorded', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(init?.method ? failJson('Could not record that.') : okJson(STOCK)),
    );
    renderFlow();

    await waitFor(() => expect(screen.getByText('Hand Soap')).toBeTruthy());
    fireEvent.click(plus('hand soap'));
    fireEvent.click(screen.getByRole('button', { name: /^done$/i }));

    await waitFor(() => expect(screen.getByText(/could not record that/i)).toBeTruthy());
    // Rolled back: the shelf is whole again.
    await waitFor(() => expect(screen.getByText(/^8 bottles$/)).toBeTruthy());
  });

  it('records what the server actually took when the shelf ran short', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      // Asked for 1, server says only 0 were left.
      Promise.resolve(init?.method ? okJson({ deducted: 0, capped: true }) : okJson(STOCK)),
    );
    renderFlow();

    await waitFor(() => expect(screen.getByText('Hand Soap')).toBeTruthy());
    fireEvent.click(plus('hand soap'));
    fireEvent.click(screen.getByRole('button', { name: /^done$/i }));

    await waitFor(() => expect(screen.getByText(/were left — recorded 0/i)).toBeTruthy());
  });

  it('sends the room and taker from the grant, never from the client', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(init?.method ? okJson({ deducted: 1 }) : okJson(STOCK)),
    );
    renderFlow();

    await waitFor(() => expect(screen.getByText('Hand Soap')).toBeTruthy());
    fireEvent.click(plus('hand soap'));
    fireEvent.click(screen.getByRole('button', { name: /^done$/i }));

    await waitFor(() => expect(fetchMock.mock.calls.some(isPost)).toBe(true));
    const post = fetchMock.mock.calls.find(isPost)!;
    expect(JSON.parse((post[1] as RequestInit).body as string)).toEqual({
      itemId: 'i-1',
      quantity: 1,
    });
  });

  it('records a pending take before Back leaves the screen', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(init?.method ? okJson({ deducted: 1 }) : okJson(STOCK)),
    );
    const { onBack } = renderFlow();

    await waitFor(() => expect(screen.getByText('Hand Soap')).toBeTruthy());
    fireEvent.click(plus('hand soap'));
    fireEvent.click(screen.getByRole('button', { name: /^back$/i }));

    await waitFor(() => expect(fetchMock.mock.calls.some(isPost)).toBe(true));
    const post = fetchMock.mock.calls.find(isPost)!;
    expect(JSON.parse((post[1] as RequestInit).body as string)).toEqual({
      itemId: 'i-1',
      quantity: 1,
    });
    expect(onBack).toHaveBeenCalled();
  });
});
