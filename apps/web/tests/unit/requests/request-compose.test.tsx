import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { RequestCompose, type ComposeSource } from '@/components/requests/request-compose';
import type { UsualItem } from '@/lib/requests/usuals';

const usuals: UsualItem[] = [
  {
    productKey: 'gloves',
    productName: 'Nitrile Gloves, Medium',
    suggested: { quantity: 12, basis: 'usual', samples: 4 },
  },
  {
    productKey: 'towels',
    productName: 'Bath Towels',
    suggested: { quantity: 7, basis: 'last', samples: 1 },
  },
];

const sources: ComposeSource[] = [
  { id: 'hub', name: 'Main Warehouse' },
  { id: 'annex', name: 'Riverside Annex' },
];

const setup = (over: Partial<Parameters<typeof RequestCompose>[0]> = {}) => {
  const onSend = vi.fn();
  const onClose = vi.fn();
  render(
    <RequestCompose
      usuals={usuals}
      sources={sources}
      defaultSourceId="hub"
      onSend={onSend}
      onClose={onClose}
      {...over}
    />,
  );
  return { onSend, onClose };
};

const send = () => fireEvent.click(screen.getByRole('button', { name: /Send request/ }));

describe('RequestCompose', () => {
  it('leads with what is usually requested — no typing in the common case', () => {
    setup();
    expect(screen.getByText('Nitrile Gloves, Medium')).toBeInTheDocument();
    expect(screen.getByText(/usually 12/)).toBeInTheDocument();
  });

  it('never asks which room — nobody thinks in rooms when they need soap', () => {
    setup();
    expect(screen.queryByLabelText(/which room/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/for which/i)).not.toBeInTheDocument();
  });

  it('does not send a room — the destination is resolved on receipt', async () => {
    const { onSend } = setup();
    fireEvent.click(screen.getByText('Nitrile Gloves, Medium'));
    send();
    await waitFor(() => {
      const arg = onSend.mock.calls[0]![0] as Record<string, unknown>;
      expect(arg).not.toHaveProperty('roomId');
    });
  });

  it('lets you request for any building, starting on the default one', () => {
    setup();
    const from = screen.getByLabelText(/Request for/) as HTMLSelectElement;
    expect(from.value).toBe('hub');
    expect(screen.getByRole('option', { name: 'Riverside Annex' })).toBeInTheDocument();
  });

  it('sends the building the requester chose, not always the default', async () => {
    const { onSend } = setup();
    fireEvent.change(screen.getByLabelText(/Request for/), { target: { value: 'annex' } });
    fireEvent.click(screen.getByText('Nitrile Gloves, Medium'));
    send();
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ fromLocationId: 'annex' })),
    );
  });

  it('does not make you pick a source when there is only one', () => {
    setup({ sources: [sources[0]!], defaultSourceId: 'hub' });
    expect(screen.queryByLabelText(/Request for/)).not.toBeInTheDocument();
  });

  it('names where it is going once something is in the basket', () => {
    setup();
    fireEvent.click(screen.getByText('Nitrile Gloves, Medium'));
    expect(screen.getByText(/Requesting for Main Warehouse/)).toBeInTheDocument();
  });

  it('sends a usual in two taps, no typing', async () => {
    const { onSend } = setup();
    fireEvent.click(screen.getByText('Nitrile Gloves, Medium'));
    send();
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith({
        fromLocationId: 'hub',
        items: [{ productKey: 'gloves', productName: 'Nitrile Gloves, Medium', quantity: 12 }],
        note: undefined,
      }),
    );
  });

  it('drops a usual in at its habitual quantity, not at one', () => {
    setup();
    fireEvent.click(screen.getByText('Nitrile Gloves, Medium'));
    expect(screen.getByText('12')).toBeInTheDocument();
  });

  it('only claims a habit when the history has seen one', () => {
    setup();
    // One sighting is a memory, not a habit — the copy must not overclaim.
    expect(screen.getByText(/last time 7/)).toBeInTheDocument();
  });

  it('says "usually" when it has earned it', () => {
    setup();
    expect(screen.getByText(/usually 12/)).toBeInTheDocument();
  });

  it('is a basket — several items go out in one request', async () => {
    const { onSend } = setup();
    fireEvent.click(screen.getByText('Nitrile Gloves, Medium'));
    fireEvent.click(screen.getByText('Bath Towels'));
    send();
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        expect.objectContaining({
          items: [
            { productKey: 'gloves', productName: 'Nitrile Gloves, Medium', quantity: 12 },
            { productKey: 'towels', productName: 'Bath Towels', quantity: 7 },
          ],
        }),
      ),
    );
  });

  it('lets you change a line without leaving the basket', async () => {
    const { onSend } = setup();
    fireEvent.click(screen.getByText('Nitrile Gloves, Medium'));
    fireEvent.click(screen.getByRole('button', { name: /More Nitrile/ }));
    send();
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        expect.objectContaining({
          items: [{ productKey: 'gloves', productName: 'Nitrile Gloves, Medium', quantity: 13 }],
        }),
      ),
    );
  });

  it('stepping a line below one takes it out — never a zero-quantity ask', () => {
    setup();
    fireEvent.click(screen.getByText('Bath Towels'));
    fireEvent.click(screen.getByRole('button', { name: /Fewer Bath Towels/ })); // 7 → 6
    // Overshoot to empty; the line drops out and the basket is empty again.
    for (let i = 0; i < 10; i += 1) {
      const fewer = screen.queryByRole('button', { name: /Fewer Bath Towels/ });
      if (!fewer) break;
      fireEvent.click(fewer);
    }
    expect(screen.queryByRole('button', { name: /Fewer Bath Towels/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Send request/ })).toBeDisabled();
  });

  it('will not send an empty basket', () => {
    setup();
    expect(screen.getByRole('button', { name: /Send request/ })).toBeDisabled();
  });

  it('carries a note when there is one to carry', async () => {
    const { onSend } = setup();
    fireEvent.click(screen.getByText('Nitrile Gloves, Medium'));
    fireEvent.change(screen.getByLabelText(/Note/), {
      target: { value: 'Running out before the weekend intake' },
    });
    send();
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        expect.objectContaining({ note: 'Running out before the weekend intake' }),
      ),
    );
  });

  it('does not send whitespace as a note', async () => {
    const { onSend } = setup();
    fireEvent.click(screen.getByText('Nitrile Gloves, Medium'));
    fireEvent.change(screen.getByLabelText(/Note/), { target: { value: '   ' } });
    send();
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ note: undefined })),
    );
  });

  it('says plainly when there is no history rather than showing an empty strip', () => {
    setup({ usuals: [] });
    expect(screen.getByText(/Nothing requested here yet/)).toBeInTheDocument();
  });

  it('closes on escape', () => {
    const { onClose } = setup();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  // The bug this fixes: the search field was a static <div>, so it could not be
  // typed into at all.
  it('the search field is a real text input you can type into', () => {
    setup();
    const search = screen.getByLabelText(/search for something to request/i);
    expect(search).toHaveProperty('tagName', 'INPUT');
    fireEvent.change(search, { target: { value: 'glo' } });
    expect(search).toHaveProperty('value', 'glo');
  });

  it('searches the whole catalog, not just the usuals', () => {
    // Bandages aren't a usual — only search can reach them.
    const catalog: UsualItem[] = [
      ...usuals,
      { productKey: 'bandage', productName: 'Adhesive Bandages', suggested: null },
    ];
    setup({ catalog });

    expect(screen.queryByText('Adhesive Bandages')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/search/i), { target: { value: 'bandage' } });
    expect(screen.getByText('Adhesive Bandages')).toBeInTheDocument();
    // The usuals label and the non-matching usuals step aside while searching.
    expect(screen.queryByText('Your usuals')).not.toBeInTheDocument();
    expect(screen.queryByText('Nitrile Gloves, Medium')).not.toBeInTheDocument();
  });

  it('search is case-insensitive and matches inside a word', () => {
    setup();
    fireEvent.change(screen.getByLabelText(/search/i), { target: { value: 'GLOV' } });
    expect(screen.getByText('Nitrile Gloves, Medium')).toBeInTheDocument();
  });

  it('adds a searched item to the basket and sends it', async () => {
    const catalog: UsualItem[] = [
      { productKey: 'bandage', productName: 'Adhesive Bandages', suggested: null },
    ];
    const { onSend } = setup({ usuals: [], catalog });

    fireEvent.change(screen.getByLabelText(/search/i), { target: { value: 'band' } });
    fireEvent.click(screen.getByText('Adhesive Bandages'));
    send();

    await waitFor(() => {
      const arg = onSend.mock.calls[0]![0] as { items: { productKey: string; quantity: number }[] };
      expect(arg.items).toEqual([
        { productKey: 'bandage', productName: 'Adhesive Bandages', quantity: 1 },
      ]);
    });
  });

  it('offers a freeform ask when nothing matches, not a dead end (PM-366)', () => {
    setup();
    fireEvent.change(screen.getByLabelText(/search/i), { target: { value: 'zzzz' } });
    expect(screen.getByText(/ask for/i)).toBeInTheDocument();
    expect(screen.queryByText(/nothing matches/i)).not.toBeInTheDocument();
  });

  it('adds a freeform line and sends it with a null productKey (PM-366)', async () => {
    const { onSend } = setup();
    fireEvent.change(screen.getByLabelText(/search/i), { target: { value: 'Foot cream' } });
    fireEvent.click(screen.getByText(/ask for/i));
    send();
    await waitFor(() => {
      const arg = onSend.mock.calls[0]![0] as {
        items: { productKey: string | null; productName: string; quantity: number }[];
      };
      expect(arg.items).toEqual([{ productKey: null, productName: 'Foot cream', quantity: 1 }]);
    });
  });

  it('keeps a freeform line and a catalog line together in one basket (PM-365 + PM-366)', async () => {
    const { onSend } = setup();
    // A catalog usual...
    fireEvent.click(screen.getByText('Nitrile Gloves, Medium'));
    // ...plus something the org doesn't track yet.
    fireEvent.change(screen.getByLabelText(/search/i), { target: { value: 'Foot cream' } });
    fireEvent.click(screen.getByText(/ask for/i));
    send();
    await waitFor(() => {
      const arg = onSend.mock.calls[0]![0] as {
        items: { productKey: string | null; productName: string; quantity: number }[];
      };
      expect(arg.items).toHaveLength(2);
      expect(arg.items).toContainEqual({
        productKey: 'gloves',
        productName: 'Nitrile Gloves, Medium',
        quantity: 12,
      });
      expect(arg.items).toContainEqual({
        productKey: null,
        productName: 'Foot cream',
        quantity: 1,
      });
    });
  });

  it('falls back to narrowing the usuals when no catalog is given', () => {
    setup(); // no catalog prop
    fireEvent.change(screen.getByLabelText(/search/i), { target: { value: 'towel' } });
    expect(screen.getByText('Bath Towels')).toBeInTheDocument();
    expect(screen.queryByText('Nitrile Gloves, Medium')).not.toBeInTheDocument();
  });
});
