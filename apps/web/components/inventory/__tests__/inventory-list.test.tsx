import { beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { InventoryList, type InventoryListRow } from '../inventory-list';

const pushMock = vi.fn();
let currentSearch = new URLSearchParams();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => currentSearch,
  usePathname: () => '/inventory',
}));

beforeEach(() => {
  pushMock.mockReset();
  currentSearch = new URLSearchParams();
});
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/components/ui/confirm-dialog', () => ({
  useConfirm: () => vi.fn().mockResolvedValue(true),
}));

function row(over: Partial<InventoryListRow> = {}): InventoryListRow {
  return {
    id: 'r1',
    name: 'Gloves',
    category: 'ppe',
    zone: null,
    vendor: null,
    iconKey: 'other',
    locationId: 'loc1',
    locationName: 'Main',
    quantity: 5,
    unit: 'boxes',
    reorderPoint: 10,
    daysRemaining: null,
    daysLabel: '',
    usagePerWeek: null,
    extendedStatus: 'running_low',
    verdict: 'restock',
    ...over,
  };
}

describe('InventoryList multi-select checkbox', () => {
  it("opens the row's own browser-camera snapshot rather than the agent queue", () => {
    render(
      <InventoryList
        rows={[row({ extendedStatus: 'needs_review' })]}
        showLocation={false}
        locationOptions={[{ id: 'loc1', name: 'Main' }]}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /needs review/i }));
    expect(pushMock).toHaveBeenCalledWith('?review=r1&detectionIndex=0', { scroll: false });
  });

  it('keeps the filters it was opened under when the snapshot opens', () => {
    currentSearch = new URLSearchParams('category=ppe&location=loc1');
    render(
      <InventoryList
        rows={[row({ extendedStatus: 'needs_review' })]}
        showLocation={false}
        locationOptions={[{ id: 'loc1', name: 'Main' }]}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /needs review/i }));

    expect(pushMock).toHaveBeenCalledWith(
      '?category=ppe&location=loc1&review=r1&detectionIndex=0',
      { scroll: false },
    );
  });

  it('reflects the checked state and marks the row selected when clicked', () => {
    render(
      <InventoryList
        rows={[row()]}
        showLocation={false}
        locationOptions={[{ id: 'loc1', name: 'Main' }]}
      />,
    );

    const box = screen.getByLabelText<HTMLInputElement>('Select Gloves');
    expect(box.checked).toBe(false);

    // The checkbox must NOT live inside the row's <a>, or ticking it would
    // navigate into the item instead of selecting it.
    expect(box.closest('a')).toBeNull();

    fireEvent.click(box);

    // The controlled checkbox must show as checked immediately after the click.
    expect(box.checked).toBe(true);
    // The sibling row (the <a>) carries the is-selected class that tints the row
    // and keeps the checkbox visible.
    const rowEl = box.closest('.inv-rowwrap')?.querySelector('.inv-row');
    expect(rowEl?.className).toContain('is-selected');
    // The bulk bar appears with the running count.
    expect(screen.getByText('1 selected')).toBeTruthy();
  });

  it('toggles back off on a second click', () => {
    render(
      <InventoryList
        rows={[row()]}
        showLocation={false}
        locationOptions={[{ id: 'loc1', name: 'Main' }]}
      />,
    );
    const box = screen.getByLabelText<HTMLInputElement>('Select Gloves');
    fireEvent.click(box);
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    expect(box.checked).toBe(false);
    expect(screen.queryByText('1 selected')).toBeNull();
  });

  it('select-all header checkbox selects every row', () => {
    render(
      <InventoryList
        rows={[row(), row({ id: 'r2', name: 'Masks' })]}
        showLocation={false}
        locationOptions={[{ id: 'loc1', name: 'Main' }]}
      />,
    );
    const all = screen.getByLabelText('Select all items');
    fireEvent.click(all);
    expect(screen.getByLabelText<HTMLInputElement>('Select Gloves').checked).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('Select Masks').checked).toBe(true);
    expect(screen.getByText('2 selected')).toBeTruthy();
  });

  it('reflects the checked state on an aggregate (multi-room) row', () => {
    const members = [
      row({ id: 'm1', locationName: 'Room A' }),
      row({ id: 'm2', locationName: 'Room B' }),
    ];
    render(
      <InventoryList
        rows={[
          row({
            id: 'agg',
            isAggregate: true,
            members,
            rooms: [{ locationName: 'Room A' } as never, { locationName: 'Room B' } as never],
          }),
        ]}
        showLocation
        locationOptions={[{ id: 'loc1', name: 'Main' }]}
      />,
    );
    const box = screen.getByLabelText<HTMLInputElement>('Select Gloves');
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    expect(box.checked).toBe(true);
    expect(screen.getByText('1 selected')).toBeTruthy();
  });

  it('aggregate rows offer Remove from the kebab, covering every member stock row', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    globalThis.fetch = fetchMock as never;
    const members = [
      row({ id: 'm1', locationName: 'Room A' }),
      row({ id: 'm2', locationName: 'Room B' }),
    ];
    render(
      <InventoryList
        rows={[
          row({
            id: 'agg',
            isAggregate: true,
            members,
            rooms: [{ locationName: 'Room A' } as never, { locationName: 'Room B' } as never],
          }),
        ]}
        showLocation
        locationOptions={[{ id: 'loc1', name: 'Main' }]}
      />,
    );

    const kebab = screen.getByLabelText('Actions for Gloves');
    const rowEl = kebab.closest('.inv-row');
    // The menu is a Radix dropdown (portal, so the table card can't clip it):
    // it opens on pointer down, as a real mouse press does, then the click lands.
    fireEvent.pointerDown(kebab, { button: 0, ctrlKey: false, pointerType: 'mouse' });
    fireEvent.click(kebab);
    // Opening the menu must not also expand the aggregate (stopPropagation).
    expect(rowEl?.getAttribute('aria-expanded')).toBe('false');
    // Aggregates can't be moved as a unit — only Remove is offered.
    expect(screen.queryByText('Move to another location…')).toBeNull();
    fireEvent.click(screen.getByText('Remove from inventory'));

    // The dialog covers all member rooms and removes each stock row.
    expect(screen.getByText(/removes it from 2 locations/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const urls = fetchMock.mock.calls.map((c) => c[0] as string).sort();
    expect(urls).toEqual(['/api/inventory/m1', '/api/inventory/m2']);
  });

  it('ticking an aggregate checkbox selects it without expanding the row', () => {
    const members = [
      row({ id: 'm1', locationName: 'Room A' }),
      row({ id: 'm2', locationName: 'Room B' }),
    ];
    render(
      <InventoryList
        rows={[
          row({
            id: 'agg',
            isAggregate: true,
            members,
            rooms: [{ locationName: 'Room A' } as never, { locationName: 'Room B' } as never],
          }),
        ]}
        showLocation
        locationOptions={[{ id: 'loc1', name: 'Main' }]}
      />,
    );
    const box = screen.getByLabelText<HTMLInputElement>('Select Gloves');
    const rowEl = box.closest('.inv-row');
    if (!rowEl) throw new Error('expected an .inv-row ancestor');

    // The aggregate row is a role="button" whose click expands it. Ticking the
    // checkbox must select it WITHOUT firing that expand toggle (the checkbox
    // stops propagation to the row). If that stopPropagation regresses, the box
    // would still toggle while also expanding the member sub-rows.
    fireEvent.click(box);
    expect(box.checked).toBe(true);
    expect(rowEl.getAttribute('aria-expanded')).toBe('false');
    // Collapsed: the member room names are not rendered.
    expect(screen.queryByText('Room A')).toBeNull();
    expect(screen.queryByText('Room B')).toBeNull();

    // Positive control — clicking the row itself DOES expand it, so the checks
    // above can't pass just because expansion is broken.
    fireEvent.click(rowEl);
    expect(rowEl.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Room A')).toBeTruthy();
    expect(screen.getByText('Room B')).toBeTruthy();
  });
});

describe('status pill — no_target (PM-432)', () => {
  it('renders a calm neutral "No target" pill for a par-less row, never Critical/Low/Good', () => {
    render(
      <InventoryList
        rows={[
          row({ extendedStatus: 'no_target', verdict: 'ok', reorderPoint: null, quantity: 0 }),
        ]}
        showLocation={false}
        locationOptions={[{ id: 'loc1', name: 'Main' }]}
      />,
    );

    const pill = screen.getByText('No target').closest('.pm-pill')!;
    // Bare .pm-pill (grey) — no severity color class.
    expect(pill.className).toBe('pm-pill');
    expect(screen.queryByText('Critical')).toBeNull();
    expect(screen.queryByText('Low')).toBeNull();
    expect(screen.queryByText('Good')).toBeNull();
  });

  it('still lets the engine verdict outrank the status pill', () => {
    // Defensive: the engine never returns restock for a par-less row, but the
    // pill's verdict-first ordering must not regress.
    render(
      <InventoryList
        rows={[row({ extendedStatus: 'no_target', verdict: 'restock', reorderPoint: null })]}
        showLocation={false}
        locationOptions={[{ id: 'loc1', name: 'Main' }]}
      />,
    );
    expect(screen.getByText('Critical')).toBeTruthy();
  });
});
