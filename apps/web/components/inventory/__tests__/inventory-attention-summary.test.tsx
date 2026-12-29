import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// The popover's rows execute a real transfer, so the panel inside it needs the
// router and toast the app shell normally provides.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));
import { InventoryAttentionSummary } from '../inventory-attention-summary';
import type {
  AttentionBuyRow,
  AttentionMoveRow,
  InventoryAttentionRow,
} from '@/lib/inventory/attention';

function row(over: Partial<AttentionBuyRow> = {}): InventoryAttentionRow {
  return {
    key: 'buy:b1:p1',
    productName: 'Gauze pads',
    buildingName: 'Main',
    detail: 'Buy 12 to cover 2 rooms',
    action: 'buy',
    buyQty: 12,
    offer: null,
    actionLabel: 'See options',
    href: '/buy?q=Gauze%20pads',
    ...over,
  };
}

function moveRow(over: Partial<AttentionMoveRow> = {}): InventoryAttentionRow {
  return {
    key: 'move:b1:p3',
    productName: 'Soap',
    buildingName: 'Main',
    detail: 'Move 6 from Storage to Kitchen',
    action: 'move',
    fromRoomName: 'Storage',
    toRoomName: 'Kitchen',
    transfer: { fromItemId: 'item-1', toRoomId: 'room-2', quantity: 6 },
    actionLabel: 'Move it',
    href: '/buy?tab=move',
    ...over,
  };
}

describe('<InventoryAttentionSummary>', () => {
  it('does not call an inventory with unset targets fully stocked', () => {
    render(<InventoryAttentionSummary rows={[]} trackedItems={5} unconfiguredTargets={5} />);
    expect(screen.getByText('Targets not configured')).toBeInTheDocument();
    expect(screen.queryByText(/fully stocked/i)).not.toBeInTheDocument();
  });
  it('reads as a reward when nothing needs attention and something is tracked, not a blank line', () => {
    render(<InventoryAttentionSummary rows={[]} trackedItems={5} />);
    expect(screen.getByText(/fully stocked/i)).toBeInTheDocument();
    // Nothing to open, so it must not pretend to be a control.
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    const bar = document.querySelector('.inv-attention-bar');
    expect(bar).toHaveClass('is-healthy');
    expect(bar).not.toHaveClass('is-empty');
  });

  it('reads as empty, not healthy, when the org tracks nothing at all', () => {
    render(<InventoryAttentionSummary rows={[]} trackedItems={0} />);
    expect(screen.getByText(/empty/i)).toBeInTheDocument();
    expect(screen.queryByText(/fully stocked/i)).not.toBeInTheDocument();
    const bar = document.querySelector('.inv-attention-bar');
    expect(bar).toHaveClass('is-empty');
    expect(bar).not.toHaveClass('is-healthy');
    // Bare .pm-pill (no is-pos/is-warn/etc modifier) is the calm neutral used
    // for "unmeasured, so no judgement" elsewhere in the app (PM-432).
    const pill = document.querySelector('.pm-pill');
    expect(pill).not.toBeNull();
    expect(pill).not.toHaveClass('is-pos');
    expect(pill).not.toHaveClass('is-warn');
    expect(pill).not.toHaveClass('is-err');
  });

  it('names the split between buying and moving, because one costs money and one does not', () => {
    render(
      <InventoryAttentionSummary
        rows={[row(), row({ key: 'buy:b1:p2' }), moveRow()]}
        trackedItems={3}
      />,
    );
    expect(screen.getByText(/3 items need/i)).toBeInTheDocument();
    expect(screen.getByText(/2 to buy · 1 to move/)).toBeInTheDocument();
  });

  it('says "1 item needs" rather than "1 items need"', () => {
    render(<InventoryAttentionSummary rows={[row()]} trackedItems={1} />);
    expect(screen.getByText(/1 item needs/i)).toBeInTheDocument();
  });

  it('omits a zero side of the split', () => {
    render(<InventoryAttentionSummary rows={[row(), row({ key: 'b2' })]} trackedItems={2} />);
    expect(screen.getByText('2 to buy')).toBeInTheDocument();
    expect(screen.queryByText(/to move/)).not.toBeInTheDocument();
  });

  it('keeps the list out of the page until it is asked for', async () => {
    // PM-427: Inventory shows stock. The attention list is one click away, not
    // a section of the page — but it still has to be reachable, with its action.
    render(<InventoryAttentionSummary rows={[row()]} trackedItems={1} />);
    expect(screen.queryByRole('heading', { name: /needs attention/i })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /needs attention/i }));
    expect(screen.getByRole('heading', { name: /needs attention/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'See options' })).toHaveAttribute(
      'href',
      '/buy?q=Gauze%20pads',
    );
  });

  it('closes on Escape, like every other popover in the shell', async () => {
    render(<InventoryAttentionSummary rows={[row()]} trackedItems={1} />);
    await userEvent.click(screen.getByRole('button', { name: /needs attention/i }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('heading', { name: /needs attention/i })).not.toBeInTheDocument();
  });
});
