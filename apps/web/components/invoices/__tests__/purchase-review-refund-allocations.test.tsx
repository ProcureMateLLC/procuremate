import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PurchaseReviewRefundAllocations } from '../purchase-review-refund-allocations';
import type { PurchaseReviewApi } from '@/lib/invoices/purchase-review-client';
import type { ReviewChoice } from '@/lib/invoices/purchase-review';
import type { ReviewFinancialTarget } from '@/lib/invoices/purchase-review-financial';

const first = '65600000-0000-4000-8000-000000000001';
const second = '65600000-0000-4000-8000-000000000002';
const reviewId = '65600000-0000-4000-8000-000000000003';
const original: ReviewFinancialTarget = {
  id: first,
  measureKind: 'verified_purchase',
  amountMinor: '7000',
  currency: 'USD',
  exponent: 2,
  supplier: 'Fixture Supply',
  reference: 'INV-A',
  businessDate: '2025-02-28',
  inventoryItemId: null,
  itemName: 'Bottles',
  category: null,
  unit: null,
  buyerUserId: null,
  allocations: [],
};
const payment: ReviewFinancialTarget = {
  ...original,
  id: reviewId,
  measureKind: 'cash_settlement',
  amountMinor: '12000',
  reference: 'PAY-A',
  allocations: [
    { targetEventId: first, amountMinor: '7000' },
    { targetEventId: second, amountMinor: '5000' },
  ],
};
function mount(
  targets: PurchaseReviewApi['targets'],
  saved: NonNullable<ReviewChoice['refundAllocations']> = [],
  selectedPayment = payment,
  savedUnallocated = '',
) {
  const api = { targets };
  const changed = vi.fn();
  function Form() {
    const [allocations, setAllocations] = useState(saved);
    const [unallocated, setUnallocated] = useState(savedUnallocated);
    return (
      <PurchaseReviewRefundAllocations
        reviewId={reviewId}
        payment={selectedPayment}
        allocations={allocations}
        unallocatedAmount={unallocated}
        onUnallocatedChange={setUnallocated}
        api={api}
        onChange={(next) => {
          changed(next);
          setAllocations(next);
        }}
      />
    );
  }
  render(<Form />);
  return changed;
}
const records = {
  targets: [original, { ...original, id: second, reference: 'INV-B', amountMinor: '5000' }],
  next: null,
};
describe('explicit split refund selection', () => {
  it('keeps a saved unallocated portion explicit without choosing a purchase', async () => {
    const changed = mount(
      vi.fn<PurchaseReviewApi['targets']>().mockResolvedValue(records),
      [],
      { ...payment, allocations: [payment.allocations[0]!] },
      '7.66',
    );
    const field = await screen.findByLabelText('Unallocated refund (USD)');
    expect(field).toHaveValue('7.66');
    expect(screen.getByText(/Originally unallocated/)).toHaveTextContent('USD 50.00');
    expect(screen.getByLabelText('Refund for INV-A (USD)')).toHaveValue('');
    fireEvent.change(field, { target: { value: '20.00' } });
    expect(field).toHaveValue('20.00');
    expect(changed).not.toHaveBeenCalled();
  });
  it('does not render stale purchase records when the original payment changes', async () => {
    const targets = vi
      .fn<PurchaseReviewApi['targets']>()
      .mockResolvedValueOnce(records)
      .mockResolvedValueOnce({
        targets: [{ ...original, id: reviewId, reference: 'INV-C' }],
        next: null,
      });
    const api = { targets };
    const props = { reviewId, api, allocations: [], onChange: vi.fn() };
    const { rerender } = render(<PurchaseReviewRefundAllocations {...props} payment={payment} />);
    await screen.findByLabelText('Refund for INV-A (USD)');
    rerender(
      <PurchaseReviewRefundAllocations
        {...props}
        payment={{ ...payment, allocations: [{ targetEventId: reviewId, amountMinor: '5000' }] }}
      />,
    );
    expect(await screen.findByLabelText('Refund for INV-C (USD)')).toHaveValue('');
    expect(screen.queryByLabelText('Refund for INV-A (USD)')).not.toBeInTheDocument();
  });
  it('loads actual original purchases and leaves amounts blank instead of distributing the refund', async () => {
    const targets = vi.fn<PurchaseReviewApi['targets']>().mockResolvedValue(records);
    const changed = mount(targets);
    const firstInput = await screen.findByLabelText('Refund for INV-A (USD)');
    expect(targets).toHaveBeenCalledWith(reviewId, 'verified_purchase', '', undefined, [
      first,
      second,
    ]);
    expect(firstInput).toHaveValue('');
    expect(screen.getByLabelText('Refund for INV-B (USD)')).toHaveValue('');
    expect(changed).not.toHaveBeenCalled();
    fireEvent.change(firstInput, { target: { value: '12.34' } });
    fireEvent.change(screen.getByLabelText('Refund for INV-B (USD)'), {
      target: { value: '7.66' },
    });
    expect(changed).toHaveBeenLastCalledWith([
      { targetEventId: first, amount: '12.34' },
      { targetEventId: second, amount: '7.66' },
    ]);
    fireEvent.change(firstInput, { target: { value: '' } });
    expect(changed).toHaveBeenLastCalledWith([{ targetEventId: second, amount: '7.66' }]);
  });
  it('restores saved exact amounts without changing them', async () => {
    const changed = mount(vi.fn<PurchaseReviewApi['targets']>().mockResolvedValue(records), [
      { targetEventId: first, amount: '12.34' },
    ]);
    expect(await screen.findByLabelText('Refund for INV-A (USD)')).toHaveValue('12.34');
    expect(changed).not.toHaveBeenCalled();
  });
  it('holds incomplete records and retries only when requested', async () => {
    const targets = vi
      .fn<PurchaseReviewApi['targets']>()
      .mockResolvedValueOnce({ targets: [original], next: null })
      .mockResolvedValue(records);
    mount(targets);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Original purchases are unavailable',
    );
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(targets).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Reload original purchases' }));
    await screen.findByLabelText('Refund for INV-B (USD)');
    expect(targets).toHaveBeenCalledTimes(2);
  });
  it('shows access failures without erasing the saved selection', async () => {
    const changed = mount(
      vi.fn<PurchaseReviewApi['targets']>().mockRejectedValue(Error('Review permission required')),
      [{ targetEventId: first, amount: '12.34' }],
    );
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Review permission required'),
    );
    expect(changed).not.toHaveBeenCalled();
  });
});
