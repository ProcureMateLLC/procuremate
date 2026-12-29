import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { GuestMove } from '@/app/r/[token]/guest-move';

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as never;
});

const okJson = (data: unknown) => ({ ok: true, json: () => Promise.resolve({ ok: true, data }) });

const OPTIONS = {
  items: [
    { itemId: 'i-1', displayName: 'Bottled Water', quantityOnHand: 8 },
    { itemId: 'i-2', displayName: 'Trash bags', quantityOnHand: 30 },
  ],
  rooms: [
    { roomId: 'r-2', name: 'Pantry', building: { id: 'b-1', name: 'Epic' } },
    { roomId: 'r-3', name: 'Storage', building: { id: 'b-2', name: 'Lives' } },
  ],
};

function renderMove(onDone = vi.fn()) {
  render(
    <GuestMove
      room={{ id: 'r-1', name: 'Supply Room' }}
      submitterName="Jamie"
      onDone={onDone}
      onBack={vi.fn()}
    />,
  );
  return onDone;
}

describe('<GuestMove> (PM-274 FE↔BE, batched in PM-333)', () => {
  it('POSTs every checked item to the one chosen destination', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (!init) return Promise.resolve(okJson(OPTIONS)); // GET options
      // The REAL server contract (PM-332, all-or-nothing): { moved, total } and no
      // `failed`. The client must treat this as a success — a stricter guard that
      // waited for `failed` broke every live move ("Couldn't confirm what moved").
      return Promise.resolve(okJson({ moved: 2, total: 2 })); // POST
    });
    const onDone = renderMove();

    await waitFor(() => expect(screen.getByLabelText(/move bottled water/i)).toBeTruthy());

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'r-2' } }); // destination
    fireEvent.click(screen.getByLabelText(/move bottled water/i));
    fireEvent.click(screen.getByLabelText(/move trash bags/i));
    fireEvent.change(screen.getByLabelText(/how many bottled water/i), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText(/how many trash bags/i), { target: { value: '4' } });

    fireEvent.click(screen.getByRole('button', { name: /move 2 items to pantry/i }));

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    const postCall = fetchMock.mock.calls.find(
      (c) => (c[1] as RequestInit | undefined)?.method === 'POST',
    );
    expect(postCall?.[0]).toBe('/api/room-qr/move');
    expect(JSON.parse((postCall![1] as RequestInit).body as string)).toEqual({
      toRoomId: 'r-2',
      lines: [
        { fromItemId: 'i-1', quantity: 3 },
        { fromItemId: 'i-2', quantity: 4 },
      ],
    });
  });

  it('groups destinations by building so two same-named rooms are distinguishable', async () => {
    fetchMock.mockResolvedValue(okJson(OPTIONS));
    renderMove();
    await waitFor(() => expect(screen.getByRole('combobox')).toBeTruthy());
    const labels = [...document.querySelectorAll('optgroup')].map((g) => g.label);
    expect(labels).toEqual(['Epic', 'Lives']);
  });

  it('blocks a quantity above what is on hand, naming the item', async () => {
    fetchMock.mockResolvedValue(okJson(OPTIONS));
    renderMove();
    await waitFor(() => expect(screen.getByLabelText(/move bottled water/i)).toBeTruthy());

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'r-2' } });
    fireEvent.click(screen.getByLabelText(/move bottled water/i));
    fireEvent.change(screen.getByLabelText(/how many bottled water/i), { target: { value: '99' } });

    expect(screen.getByText(/only 8 of bottled water on hand/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /move 1 item to pantry/i })).toBeDisabled();
  });

  it('cannot submit before a destination is chosen', async () => {
    fetchMock.mockResolvedValue(okJson(OPTIONS));
    renderMove();
    await waitFor(() => expect(screen.getByLabelText(/move bottled water/i)).toBeTruthy());
    fireEvent.click(screen.getByLabelText(/move bottled water/i));
    expect(screen.getByRole('button', { name: /move 1 item/i })).toBeDisabled();
  });

  it('the named back control at the top goes back', async () => {
    fetchMock.mockResolvedValue(okJson(OPTIONS));
    const onBack = vi.fn();
    render(
      <GuestMove
        room={{ id: 'r-1', name: 'Supply Room' }}
        submitterName="Jamie"
        onDone={vi.fn()}
        onBack={onBack}
      />,
    );
    await waitFor(() => expect(screen.getByLabelText(/move bottled water/i)).toBeTruthy());
    // The chevron is aria-hidden, so the control's name is just the room.
    fireEvent.click(screen.getByRole('button', { name: 'Supply Room' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  // All-or-nothing on the server (PM-332): an ok response means the whole order
  // moved. A response missing `moved` never confirmed anything, so it must not
  // read as a silent success — the stock may or may not have moved.
  it('refuses to claim success when the response omits the tally', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (!init) return Promise.resolve(okJson(OPTIONS));
      return Promise.resolve(okJson({ nonsense: true }));
    });
    const onDone = renderMove();
    await waitFor(() => expect(screen.getByLabelText(/move bottled water/i)).toBeTruthy());

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'r-2' } });
    fireEvent.click(screen.getByLabelText(/move bottled water/i));
    fireEvent.click(screen.getByRole('button', { name: /move 1 item to pantry/i }));

    await waitFor(() => expect(screen.getByText(/couldn't confirm/i)).toBeTruthy());
    expect(onDone).not.toHaveBeenCalled();
  });

  it('shows a calm empty state when the room has nothing to move', async () => {
    fetchMock.mockResolvedValue(
      okJson({
        items: [],
        rooms: [{ roomId: 'r-2', name: 'Pantry', building: { id: 'b-1', name: 'Epic' } }],
      }),
    );
    renderMove();
    await waitFor(() => expect(screen.getByText(/nothing in Supply Room to move/i)).toBeTruthy());
  });
});
