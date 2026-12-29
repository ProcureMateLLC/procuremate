import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { describeStockDiscrepancy } from '@/lib/inventory/stock-discrepancies';
import { StockDiscrepancyPill, stockDiscrepancyHref } from '../stock-discrepancy-pill';
import { InventoryList, type InventoryListRow } from '../inventory-list';

const pushMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/inventory',
}));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/components/ui/confirm-dialog', () => ({
  useConfirm: () => vi.fn().mockResolvedValue(true),
}));

beforeEach(() => pushMock.mockReset());

const READING = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SOAP = '11111111-1111-4111-8111-111111111111';
const warn = describeStockDiscrepancy({
  kind: 'count_may_be_off',
  itemId: SOAP,
  resultId: READING,
  taken: 3,
  recorded: 1,
  seenAt: '2026-10-22T10:00:00.000Z',
});
const quiet = describeStockDiscrepancy({
  kind: 'recount_differed',
  itemId: SOAP,
  previous: 6,
  counted: 4,
  countedAt: '2026-10-22T08:00:00.000Z',
});

function row(over: Partial<InventoryListRow> = {}): InventoryListRow {
  return {
    id: SOAP,
    name: 'Soap',
    category: 'supplies',
    zone: null,
    vendor: null,
    iconKey: 'other',
    locationId: 'loc1',
    locationName: 'Pantry',
    quantity: 1,
    unit: 'bottles',
    reorderPoint: 4,
    daysRemaining: null,
    daysLabel: '',
    usagePerWeek: null,
    extendedStatus: 'running_low',
    verdict: 'move',
    ...over,
  };
}

describe('StockDiscrepancyPill', () => {
  it('links a warning to the item’s Count now, as a warning', () => {
    render(<StockDiscrepancyPill discrepancy={warn} />);
    const link = screen.getByRole('link', { name: warn.sentence });
    expect(link).toHaveAttribute('href', stockDiscrepancyHref(SOAP));
    expect(link).toHaveAttribute('href', `/inventory/${SOAP}#count-may-be-off`);
    expect(link).toHaveClass('pm-pill', 'is-warn');
    expect(link).not.toHaveClass('is-violet');
    expect(link).toHaveTextContent('Count may be off');
  });

  it('is a button inside a row link: it navigates and the row does not', () => {
    const rowClick = vi.fn();
    render(
      <div role="presentation" onClick={rowClick}>
        <StockDiscrepancyPill discrepancy={warn} placement="in-link" />
      </div>,
    );
    expect(screen.queryByRole('link')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: warn.sentence }));
    expect(pushMock).toHaveBeenCalledWith(`/inventory/${SOAP}#count-may-be-off`);
    expect(rowClick).not.toHaveBeenCalled();
  });

  it('needs no link on the item’s own page', () => {
    render(<StockDiscrepancyPill discrepancy={warn} placement="here" />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('Count may be off')).toHaveClass('pm-pill', 'is-warn');
  });

  it('shows a corrected recount as the grey pill, with nothing to open', () => {
    render(<StockDiscrepancyPill discrepancy={quiet} placement="in-link" />);
    const pill = screen.getByText('Recount: 2 fewer than recorded');
    expect(pill).toHaveClass('pm-pill');
    expect(pill).not.toHaveClass('is-warn');
    expect(pill).toHaveAttribute('title', quiet.sentence);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('renders nothing without a discrepancy', () => {
    const { container } = render(<StockDiscrepancyPill discrepancy={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('InventoryList with a discrepancy', () => {
  it('never nests an anchor inside the row’s link', () => {
    const { container } = render(
      <InventoryList
        rows={[row({ discrepancy: warn })]}
        showLocation={false}
        locationOptions={[{ id: 'loc1', name: 'Pantry' }]}
      />,
    );
    expect(container.querySelectorAll('a a')).toHaveLength(0);
    const flag = screen.getByRole('button', { name: warn.sentence });
    expect(flag.closest('a')).not.toBeNull();
    fireEvent.click(flag);
    expect(pushMock).toHaveBeenCalledWith(`/inventory/${SOAP}#count-may-be-off`);
    // The Move verdict still reads as Move: the flag sits beside it.
    expect(screen.getByText('Move')).toBeInTheDocument();
  });

  it('keeps a grouped row closed when its flag is clicked', () => {
    const member = row({ discrepancy: warn });
    const other = row({
      id: '22222222-2222-4222-8222-222222222222',
      locationId: 'loc2',
      locationName: 'Closet',
    });
    render(
      <InventoryList
        rows={[
          row({
            discrepancy: warn,
            isAggregate: true,
            members: [member, other],
            rooms: [
              { locationId: 'loc1', locationName: 'Pantry', quantity: 1, itemIds: [SOAP] },
              { locationId: 'loc2', locationName: 'Closet', quantity: 1, itemIds: [other.id] },
            ],
          }),
        ]}
        showLocation
        locationOptions={[
          { id: 'loc1', name: 'Pantry' },
          { id: 'loc2', name: 'Closet' },
        ]}
      />,
    );
    const group = screen.getAllByRole('button').find((el) => el.getAttribute('aria-expanded'));
    expect(group).toBeDefined();
    const before = group!.getAttribute('aria-expanded');
    fireEvent.click(screen.getAllByRole('button', { name: warn.sentence })[0]!);
    expect(group!.getAttribute('aria-expanded')).toBe(before);
    expect(pushMock).toHaveBeenCalledTimes(1);
  });

  it('shows no flag for a row without one', () => {
    render(
      <InventoryList
        rows={[row()]}
        showLocation={false}
        locationOptions={[{ id: 'loc1', name: 'Pantry' }]}
      />,
    );
    expect(screen.queryByText('Count may be off')).toBeNull();
    expect(screen.queryByText(/Recount:/)).toBeNull();
  });
});
