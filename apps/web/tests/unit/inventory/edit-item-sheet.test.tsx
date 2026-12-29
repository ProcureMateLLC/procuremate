import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { EditItemSheet, parsePrice } from '@/app/(app)/inventory/[id]/edit/edit-item-sheet';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as never;
});

const initial = {
  displayName: 'Bottled Water',
  category: 'food',
  locationId: 'loc-1',
  reorderPoint: 8,
  unit: 'case',
  canonicalUnit: 'each',
  primaryVendor: '',
  brand: '',
  unitCost: null,
  quantityOnHand: 10,
};

const renderSheet = () =>
  render(
    <EditItemSheet
      itemId="item-1"
      initial={initial}
      locations={[{ id: 'loc-1', name: 'Main supply room' }]}
    />,
  );

describe('<EditItemSheet> editable quantity', () => {
  it('posts the on-hand delta to the adjust endpoint when quantity changes', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: { id: 'item-1' } }),
      }) // PATCH metadata
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: { change_id: 'c1' } }),
      }); // adjust

    renderSheet();
    fireEvent.change(screen.getByDisplayValue('10'), { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const [url, init] = fetchMock.mock.calls[1] as [string, { method: string; body: string }];
    expect(url).toBe('/api/inventory/item-1/adjust');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toMatchObject({ delta: 5, source: 'manual' });
  });

  it('does not call the adjust endpoint when only metadata changes', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: { id: 'item-1' } }),
    });
    renderSheet();
    fireEvent.change(screen.getByDisplayValue('Bottled Water'), {
      target: { value: 'Spring Water' },
    });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/inventory/item-1');
  });

  it('sends the typed price per unit instead of silently dropping it', async () => {
    // The field carried a POWERS SAVINGS badge and toasted "Updated" while the
    // payload omitted it entirely — an add-then-edit lost the price.
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: { id: 'item-1' } }),
    });
    renderSheet();
    fireEvent.click(screen.getByRole('button', { name: /Price & vendor/i }));
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '4.99' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    expect(JSON.parse(init.body)).toMatchObject({ unit_cost: 4.99 });
  });

  it('enables Save for a price-only edit', async () => {
    renderSheet();
    // Before, price was outside the dirty check, so a price-only edit left Save
    // disabled and the only way to "save" it also dropped it.
    expect(screen.getByRole('button', { name: /save changes/i })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Price & vendor/i }));
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '2.50' } });
    expect(screen.getByRole('button', { name: /save changes/i })).not.toBeDisabled();
  });
});

describe('parsePrice', () => {
  it('reads a plain amount, tolerating a leading $', () => {
    expect(parsePrice('4.99')).toBe(4.99);
    expect(parsePrice('$4.99')).toBe(4.99);
    expect(parsePrice(' 12 ')).toBe(12);
  });

  it('treats blank as "clear the price"', () => {
    expect(parsePrice('')).toBeNull();
    expect(parsePrice('   ')).toBeNull();
  });

  it('rejects junk and negatives rather than sending NaN', () => {
    expect(parsePrice('abc')).toBeNull();
    expect(parsePrice('-3')).toBeNull();
  });

  it('preserves the typed amount rather than rounding it in float', () => {
    // Rounding to cents via Math.round(n * 100) turns 34.995 into 34.99, because
    // the double is 34.99499999999999744. Keep what the user typed.
    expect(parsePrice('34.995')).toBe(34.995);
    expect(parsePrice('4.999')).toBe(4.999);
  });

  it('round-trips a stored price without looking dirty', () => {
    // The dirty check compares parsePrice(text) against initial.unitCost.
    expect(parsePrice('4.99')).toBe(4.99);
    expect(parsePrice(String(4.99))).toBe(4.99);
  });
});
