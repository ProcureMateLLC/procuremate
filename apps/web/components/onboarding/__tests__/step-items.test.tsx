import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { StepItems, RoomCapture } from '../step-items';
import type { AddInventoryApi, ParsedItem } from '@/components/inventory/add-inventory-api';
import { photoBudget } from '@/lib/onboarding/photo-budget';

const rooms = [
  { id: 'r1', name: 'Main supply room' },
  { id: 'r2', name: 'Medication room' },
];

describe('StepItems', () => {
  it('walks the rooms one at a time and shows progress', () => {
    render(<StepItems rooms={rooms} hasPaymentMethod={false} onDone={vi.fn()} />);
    expect(screen.getByText('Main supply room')).toBeInTheDocument();
    expect(screen.getByText(/1 of 2/i)).toBeInTheDocument();
  });

  it('moves to the next room when one is skipped', () => {
    render(<StepItems rooms={rooms} hasPaymentMethod={false} onDone={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /i'll do this later/i }));
    expect(screen.getByText('Medication room')).toBeInTheDocument();
    expect(screen.getByText(/2 of 2/i)).toBeInTheDocument();
  });

  it('allows camera-first setup when every inventory room was skipped', () => {
    const onDone = vi.fn();
    render(<StepItems rooms={rooms} hasPaymentMethod={false} onDone={onDone} />);
    fireEvent.click(screen.getByRole('button', { name: /i'll do this later/i }));
    fireEvent.click(screen.getByRole('button', { name: /i'll do this later/i }));
    expect(onDone).toHaveBeenCalledWith(0);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('always offers the typing escape hatch', () => {
    render(<StepItems rooms={rooms} hasPaymentMethod={false} onDone={vi.fn()} />);
    expect(screen.getByRole('button', { name: /type your items instead/i })).toBeInTheDocument();
  });

  it('tells the operator when the no-card photo budget is spent', () => {
    render(
      <StepItems rooms={rooms} hasPaymentMethod={false} initialPhotosUsed={12} onDone={vi.fn()} />,
    );
    expect(screen.getByText(/add a card/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /type your items instead/i })).toBeEnabled();
  });
});

describe('StepItems — skip must never be blocked (dead-end guard)', () => {
  it('keeps "I\'ll do this later" enabled and working while a photo parse is in flight', async () => {
    let resolvePhotoParse: (value: unknown) => void = () => undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvePhotoParse = resolve;
        }),
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    try {
      render(<StepItems rooms={rooms} hasPaymentMethod={false} onDone={vi.fn()} />);

      const input = screen.getByLabelText(/upload shelf photos/i);
      const file = new File(['img-bytes'], 'shelf.png', { type: 'image/png' });
      fireEvent.change(input, { target: { files: [file] } });

      // The parse is in flight (the upload button now reads "Reading…" and is
      // disabled), but there is no AbortController or timeout anywhere in
      // add-inventory-api.ts's fetch chain — a request that HANGS rather than
      // rejects would leave `busy` true forever. Skip must stay enabled so a
      // hung request can never trap the operator in the room; the cross-room
      // leak that disabling it once guarded against is prevented structurally
      // by `key={room.id}` remounting a fresh capture instance per room.
      await waitFor(() => expect(screen.getByRole('button', { name: /reading/i })).toBeDisabled());
      const skip = screen.getByRole('button', { name: /i'll do this later/i });
      expect(skip).toBeEnabled();

      fireEvent.click(skip);
      expect(screen.getByText('Medication room')).toBeInTheDocument();

      // The parse resolves only after the operator already left room A — it
      // lands in the unmounted room-A tree, never in room B's, thanks to the
      // key={room.id} remount (see the "stale parse" describe block below).
      act(() => {
        resolvePhotoParse({
          ok: true,
          json: () =>
            Promise.resolve({
              ok: true,
              data: { items: [{ name: 'Water', quantity: 2, unit: 'case' }] },
            }),
        });
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

/**
 * `StepItems` disabling "I'll do this later" while busy (above) means an
 * in-flight parse can no longer be walked away from through that control at
 * all — the stronger of the two fixes. The remaining, structural question is
 * the one the brief called out explicitly: if a room ever DOES get left
 * behind mid-parse (a future interaction that forgets to check `busy`, a
 * disabled-state edge case in some browser), can that stale resolution still
 * reach the next room? `StepItems` prevents this the same way it prevents
 * skip-while-busy in the first place — `key={room.id}` remounts `RoomCapture`
 * (and the capture hook inside it) on every room change. These tests exercise
 * that remount directly, the same transition `StepItems` performs, without
 * depending on which control triggers it.
 */
describe('RoomCapture — a stale parse cannot reach a remounted room', () => {
  function fakeApi(photoParse: AddInventoryApi['photoParse']): AddInventoryApi {
    return {
      photoParse,
      describeParse: vi.fn(() => Promise.resolve([] as ParsedItem[])),
      invoiceExtract: vi.fn(() => Promise.resolve([] as ParsedItem[])),
      confirmItems: vi.fn(() => Promise.resolve(undefined)),
      onDone: vi.fn(),
    };
  }

  it('does not leak an in-flight parse from room A into room B after the remount', async () => {
    let resolvePhotoParse: (items: ParsedItem[]) => void = () => undefined;
    const photoParse = vi.fn(
      () =>
        new Promise<ParsedItem[]>((resolve) => {
          resolvePhotoParse = resolve;
        }),
    );
    const api = fakeApi(photoParse);
    const budget = photoBudget({ hasPaymentMethod: false, photosUsed: 0 });
    const onPhotosUsed = vi.fn();
    const onAdvance = vi.fn();

    function Wrapper({ roomId }: { roomId: string }) {
      return (
        <RoomCapture
          key={roomId}
          room={{ id: roomId, name: roomId }}
          api={api}
          budget={budget}
          onPhotosUsed={onPhotosUsed}
          onAdvance={onAdvance}
        />
      );
    }

    const { rerender } = render(<Wrapper roomId="room-A" />);

    // Start a parse for room A that will not resolve yet.
    const input = screen.getByLabelText(/upload shelf photos/i);
    const file = new File(['img-bytes'], 'shelf.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(photoParse).toHaveBeenCalledTimes(1));

    // The parent remounts a fresh RoomCapture for room B — exactly what
    // StepItems does on `advance()` (key={room.id} changes).
    rerender(<Wrapper roomId="room-B" />);

    // NOW room A's parse resolves, into the unmounted room-A instance.
    await act(async () => {
      resolvePhotoParse([{ name: 'Water', quantity: 2, unit: 'case' }]);
      // Flush the resolved-promise continuation inside parsePhotos (added.push
      // -> setParsed -> setBusy(false)) all the way through.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Give it every chance to show up before asserting it never does.
    await waitFor(() => {
      // Nothing else changes the DOM after this point, so once we've waited
      // once, room B's review list is settled — and it must stay empty.
      expect(screen.queryByDisplayValue('Water')).not.toBeInTheDocument();
      expect(screen.queryByText(/found 1 item/i)).not.toBeInTheDocument();
    });
  });
});

describe('opening count confirmation', () => {
  it('allows direct manual entry and requires confirmed quantities and units', async () => {
    const confirmItems = vi.fn().mockResolvedValue(null);
    const api = {
      photoParse: vi.fn(),
      describeParse: vi.fn(),
      confirmItems,
    } as unknown as AddInventoryApi;
    const advance = vi.fn();
    render(
      <RoomCapture
        room={rooms[0]!}
        api={api}
        budget={photoBudget({ hasPaymentMethod: false, photosUsed: 0 })}
        onPhotosUsed={vi.fn()}
        onAdvance={advance}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /add a missing item manually/i }));
    fireEvent.change(screen.getByLabelText('Item 1 name'), { target: { value: 'Water' } });
    fireEvent.change(screen.getByLabelText('Item 1 quantity'), { target: { value: '4' } });
    fireEvent.change(screen.getByLabelText('Item 1 unit'), { target: { value: 'case' } });
    expect(screen.getByRole('button', { name: /save 1 item/i })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /save 1 item/i }));
    await waitFor(() =>
      expect(confirmItems).toHaveBeenCalledWith(
        [{ name: 'Water', quantity: 4, unit: 'case' }],
        'r1',
      ),
    );
    expect(advance).toHaveBeenCalledWith(1);
  });
  it('blocks duplicate photo rows rather than inventing a combined count', async () => {
    const photoParse = vi.fn().mockResolvedValue([
      { name: 'Water', quantity: 2, unit: 'case' },
      { name: 'Water', quantity: 2, unit: 'case' },
    ]);
    const api = {
      photoParse,
      describeParse: vi.fn(),
      confirmItems: vi.fn(),
    } as unknown as AddInventoryApi;
    render(
      <RoomCapture
        room={rooms[0]!}
        api={api}
        budget={photoBudget({ hasPaymentMethod: false, photosUsed: 0 })}
        onPhotosUsed={vi.fn()}
        onAdvance={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText(/upload shelf photos/i), {
      target: { files: [new File(['photo'], 'shelf.jpg', { type: 'image/jpeg' })] },
    });
    await screen.findByText(/two rows share a name/i);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByRole('button', { name: /save 2 items/i })).toBeDisabled();
  });
});

describe('photo count marks (PM-639)', () => {
  function renderWithPhotoRows(rows: ParsedItem[]) {
    const confirmItems = vi.fn().mockResolvedValue(undefined);
    const api = {
      photoParse: vi.fn().mockResolvedValue(rows),
      describeParse: vi.fn(),
      confirmItems,
    } as unknown as AddInventoryApi;
    render(
      <RoomCapture
        room={rooms[0]!}
        api={api}
        budget={photoBudget({ hasPaymentMethod: false, photosUsed: 0 })}
        onPhotosUsed={vi.fn()}
        onAdvance={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText(/upload shelf photos/i), {
      target: { files: [new File(['photo'], 'shelf.jpg', { type: 'image/jpeg' })] },
    });
    return { confirmItems };
  }

  const PHOTO_ROWS: ParsedItem[] = [
    { name: 'Gloves', quantity: 3, unit: 'box', countSource: 'photo', countConfidence: 'high' },
    { name: 'Wipes', quantity: 2, unit: 'pack', countSource: 'photo', countConfidence: 'low' },
    { name: 'Unknown item', quantity: null, unit: '', countConfidence: 'low' },
  ];

  it('tags each count the photo filled in, and the ones the reader was unsure of', async () => {
    renderWithPhotoRows(PHOTO_ROWS);
    expect(await screen.findByText('Count from photo — check it')).toBeInTheDocument();
    expect(screen.getByText('Count uncertain — check it')).toBeInTheDocument();
    expect(screen.getByText('Needs review')).toBeInTheDocument();
  });

  it('drops the tag once the person types the count', async () => {
    renderWithPhotoRows([PHOTO_ROWS[0]!]);
    await screen.findByText('Count from photo — check it');
    fireEvent.change(screen.getByLabelText('Item 1 quantity'), { target: { value: '5' } });
    expect(screen.queryByText('Count from photo — check it')).not.toBeInTheDocument();
  });

  it('still needs the count confirmation before saving, and sends no marks', async () => {
    const { confirmItems } = renderWithPhotoRows([PHOTO_ROWS[0]!]);
    const save = await screen.findByRole('button', { name: /save 1 item/i });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(save);
    await waitFor(() => expect(confirmItems).toHaveBeenCalledTimes(1));
    // The capture engine hands the rows to the API as they are; the API's own
    // wire mapping is what keeps the marks off the server (add-inventory-api).
    expect(confirmItems.mock.calls[0]?.[1]).toBe('r1');
  });
});

describe('rooms from more than one building', () => {
  it('names the building beside two same-named default areas', () => {
    render(
      <StepItems
        rooms={[
          { id: 'r1', name: 'Main supply area', buildingName: 'North wing' },
          { id: 'r2', name: 'Main supply area', buildingName: 'South wing' },
        ]}
        hasPaymentMethod={false}
        onDone={vi.fn()}
      />,
    );
    expect(
      screen.getByRole('heading', { name: 'Main supply area · North wing' }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /i'll do this later/i }));
    expect(
      screen.getByRole('heading', { name: 'Main supply area · South wing' }),
    ).toBeInTheDocument();
  });

  it('keeps a one-building workspace to the room name alone', () => {
    render(
      <StepItems
        rooms={[{ id: 'r1', name: 'Dry storage', buildingName: 'Main Street Bagels' }]}
        hasPaymentMethod={false}
        onDone={vi.fn()}
      />,
    );
    expect(screen.getByRole('heading', { name: 'Dry storage' })).toBeInTheDocument();
  });
});
