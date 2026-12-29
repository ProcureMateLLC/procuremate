import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { InventoryAttention } from '../inventory-attention';
import type { AttentionBuyRow, AttentionMoveRow } from '@/lib/inventory/attention';

const refreshMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: refreshMock }),
}));

const successToast = vi.fn();
const errorToast = vi.fn();
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: successToast, error: errorToast }),
}));

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  refreshMock.mockReset();
  successToast.mockReset();
  errorToast.mockReset();
  globalThis.fetch = fetchMock as never;
});

function moveRow(over: Partial<AttentionMoveRow> = {}): AttentionMoveRow {
  return {
    key: 'move:b1:soap',
    productName: 'Soap',
    buildingName: 'Main',
    detail: 'Move 6 from Storage to Kitchen',
    action: 'move',
    fromRoomName: 'Storage',
    toRoomName: 'Kitchen',
    transfer: { fromItemId: 'item-9', toRoomId: 'room-kitchen', quantity: 6 },
    actionLabel: 'Move it',
    href: '/buy?tab=move',
    ...over,
  };
}

function buyRow(over: Partial<AttentionBuyRow> = {}): AttentionBuyRow {
  return {
    key: 'buy:b1:gloves',
    productName: 'Gloves',
    buildingName: 'Main',
    detail: 'Buy 7 to cover 1 room',
    action: 'buy',
    buyQty: 7,
    offer: null,
    actionLabel: 'See options',
    href: '/buy?q=Gloves&cart=Gloves',
    ...over,
  };
}

describe('<InventoryAttention>', () => {
  it('executes the move in place instead of sending the user somewhere to do it', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ ok: true, data: {} }) });
    render(<InventoryAttention rows={[moveRow()]} trackedItems={1} />);

    fireEvent.click(screen.getByRole('button', { name: 'Mark it moved' }));

    await waitFor(() => expect(successToast).toHaveBeenCalledWith('Moved'));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/inventory/item-9/transfer',
      expect.objectContaining({ method: 'POST' }),
    );
    // The board recomputes from live on-hand, so the row has to be re-read.
    expect(refreshMock).toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: 'Moved' })).toBeDisabled();
  });

  it('says why a refused move failed and leaves the row actionable', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      json: () => Promise.resolve({ ok: false, error: { message: 'Not enough on hand' } }),
    });
    render(<InventoryAttention rows={[moveRow()]} trackedItems={1} />);

    fireEvent.click(screen.getByRole('button', { name: 'Mark it moved' }));

    await waitFor(() => expect(errorToast).toHaveBeenCalledWith('Not enough on hand'));
    expect(refreshMock).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Mark it moved' })).toBeEnabled();
  });

  it('does not fire twice when the button is double-clicked', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ ok: true, data: {} }) });
    render(<InventoryAttention rows={[moveRow()]} trackedItems={1} />);

    const button = screen.getByRole('button', { name: 'Mark it moved' });
    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => expect(successToast).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('links out when the giving room has no record to debit', () => {
    render(<InventoryAttention rows={[moveRow({ transfer: null })]} trackedItems={1} />);
    expect(screen.queryByRole('button', { name: 'Mark it moved' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Move it' })).toHaveAttribute('href', '/buy?tab=move');
  });

  it('shows what the buy costs before asking for the click', () => {
    render(
      <InventoryAttention
        rows={[buyRow({ offer: { vendorName: 'Amazon', landedCost: 4.2 } })]}
        trackedItems={1}
      />,
    );
    expect(screen.getByText(/Amazon/)).toBeInTheDocument();
    expect(screen.getByText(/\$4\.20\/unit/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'See options' })).toHaveAttribute(
      'href',
      '/buy?q=Gloves&cart=Gloves',
    );
  });

  it('stays quiet about price rather than guessing when nothing is on file', () => {
    render(<InventoryAttention rows={[buyRow()]} trackedItems={1} />);
    expect(screen.queryByText(/Best price/)).not.toBeInTheDocument();
  });

  it('reads as a reward when tracked items are all stocked', () => {
    render(<InventoryAttention rows={[]} trackedItems={4} />);
    expect(screen.getByText(/fully stocked/i)).toBeInTheDocument();
    expect(screen.queryByText(/empty/i)).not.toBeInTheDocument();
    expect(document.querySelector('.inv-attention-healthy')).toBeInTheDocument();
    expect(document.querySelector('.inv-attention-empty')).not.toBeInTheDocument();
  });

  it('reads as empty, not stocked, when the org tracks nothing at all', () => {
    render(<InventoryAttention rows={[]} trackedItems={0} />);
    expect(screen.getByText(/empty/i)).toBeInTheDocument();
    expect(screen.queryByText(/fully stocked/i)).not.toBeInTheDocument();
    expect(document.querySelector('.inv-attention-empty')).toBeInTheDocument();
    expect(document.querySelector('.inv-attention-healthy')).not.toBeInTheDocument();
  });
});
