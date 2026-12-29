import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PurchaseReviewFlow } from '../purchase-review-flow';
import { reviewFixture } from '@/tests/fixtures/purchase-review';
import type { ReviewContext, ReviewDraft, ReviewRequest } from '@/lib/invoices/purchase-review';
import type { PurchaseReviewApi } from '@/lib/invoices/purchase-review-client';
import type { InvoiceDocumentV2 } from '@procuremate/shared-types';
vi.mock('../purchase-review-document', () => ({
  PurchaseReviewDocument: () => <div aria-label="Original source">Original synthetic invoice</div>,
}));
const fixture = reviewFixture();
const id = '65700000-0000-4000-8000-000000000001';
let draft: ReviewDraft;
let api: PurchaseReviewApi;
let receive = vi.fn<(document: InvoiceDocumentV2) => void>();
beforeEach(() => {
  draft = {
    id,
    revision: 1,
    state: 'pending',
    sourcePath: 'org/fixture/invoice.pdf',
    sourceHash: 'a'.repeat(64),
    original: fixture.document,
    document: structuredClone(fixture.document),
    choices: [],
    checkedSource: false,
    result: null,
    updatedAt: '2026-10-25T00:00:00Z',
  };
  receive = vi.fn();
  api = {
    targets: vi.fn().mockResolvedValue({ targets: [], next: null }),
    extract: vi.fn().mockResolvedValue({
      extracted: draft.document,
      file_url: null,
      file_path: draft.sourcePath,
    }),
    list: vi.fn().mockResolvedValue({
      reviews: [
        {
          id,
          state: 'pending',
          supplier: 'Fixture Supply',
          date: '2025-02-28',
          gross: '120.00',
          currency: 'USD',
          updatedAt: draft.updatedAt,
        },
      ],
      next: null,
    }),
    load: vi.fn().mockImplementation((): Promise<ReviewContext> =>
      Promise.resolve({
        ...fixture,
        draft,
        moreProducts: false,
      }),
    ),
    write: vi.fn().mockImplementation((input: ReviewRequest) => {
      if (input.action === 'personalization') {
        draft = { ...draft, personalization: { enabled: input.enabled, available: true } };
        return Promise.resolve(draft);
      }
      draft = {
        ...draft,
        revision: draft.revision + 1,
        state:
          input.action === 'reject'
            ? 'rejected'
            : input.action === 'confirm'
              ? input.purpose === 'shipment'
                ? 'linked'
                : 'confirmed'
              : 'pending',
        ...('document' in input ? { document: input.document } : {}),
        ...('choices' in input
          ? {
              choices: input.choices,
              checkedSource: input.checkedSource,
              paymentEvidenceChecked: input.paymentEvidenceChecked,
              purpose: input.purpose,
            }
          : {}),
      };
      return Promise.resolve(draft);
    }),
  };
});
async function resume() {
  render(<PurchaseReviewFlow onCancel={vi.fn()} onReceive={receive} api={api} />);
  fireEvent.click(await screen.findByRole('button', { name: /Fixture Supply.*pending/ }));
  await screen.findByRole('heading', { name: '11 lines matched · 1 need your decision' });
}
function chooseUnallocated() {
  const line = screen
    .getAllByRole('group')
    .find((group) => within(group).queryByText(/Choose the exact product/));
  if (!line) throw Error('unresolved line missing');
  fireEvent.change(within(line).getByLabelText('Exact inventory product'), {
    target: { value: 'unallocated' },
  });
  fireEvent.click(screen.getByLabelText(/I checked this purchase/));
}
describe('purchase capture review states', () => {
  it('requires a separate explicit recommendation choice and persists withdrawal without receiving', async () => {
    draft.state = 'confirmed';
    draft.personalization = { enabled: false, available: true };
    await resume();
    const consent = screen.getByRole('checkbox', { name: /Use this evidence for my organization/ });
    expect(consent).not.toBeChecked();
    fireEvent.click(consent);
    await screen.findByText('Recommendation permission saved.');
    expect(vi.mocked(api.write).mock.calls.at(-1)?.[0]).toMatchObject({
      action: 'personalization',
      id,
      enabled: true,
      expectedEnabled: false,
    });
    expect(consent).toBeChecked();
    fireEvent.click(consent);
    await screen.findByText(
      'Recommendation permission withdrawn. Financial records are preserved.',
    );
    expect(vi.mocked(api.write).mock.calls.at(-1)?.[0]).toMatchObject({
      action: 'personalization',
      id,
      enabled: false,
      expectedEnabled: true,
    });
    expect(consent).not.toBeChecked();
    expect(receive).not.toHaveBeenCalled();
  });
  it('cannot enable recommendation use after source rights are withdrawn', async () => {
    draft.state = 'confirmed';
    draft.personalization = { enabled: false, available: false };
    await resume();
    expect(
      screen.getByRole('checkbox', { name: /Use this evidence for my organization/ }),
    ).toBeDisabled();
    expect(screen.getByText(/Current source permissions/)).toBeVisible();
    expect(api.write).not.toHaveBeenCalled();
  });
  it('keeps the saved recommendation choice when a permission write fails', async () => {
    draft.state = 'confirmed';
    draft.personalization = { enabled: false, available: true };
    vi.mocked(api.write).mockRejectedValueOnce(new Error('Permission changed'));
    await resume();
    const consent = screen.getByRole('checkbox', { name: /Use this evidence for my organization/ });
    fireEvent.click(consent);
    expect(await screen.findByRole('alert')).toHaveTextContent('Permission changed');
    expect(consent).not.toBeChecked();
    const first = vi.mocked(api.write).mock.calls.at(-1)?.[0];
    fireEvent.click(consent);
    await screen.findByText('Recommendation permission saved.');
    expect(vi.mocked(api.write).mock.calls.at(-1)?.[0]).toEqual(first);
    expect(consent).toBeChecked();
  });

  it('resumes classified order evidence and records only the explicitly reviewed commitment', async () => {
    draft.purpose = 'order_confirmation';
    draft.sourceKind = 'order_confirmation';
    draft.document.document_type = 'unknown';
    await resume();
    expect(screen.getByLabelText('Document type')).toHaveValue('order_confirmation');
    expect(screen.getByText(/Mailbox hint: order confirmation/)).toBeVisible();
    expect(screen.queryByText('Match a recorded order (optional)')).toBeNull();
    const confirm = screen.getByRole('button', { name: 'Record order commitment' });
    expect(confirm).toBeDisabled();
    chooseUnallocated();
    fireEvent.click(confirm);
    await screen.findByText('Order commitment recorded. No purchase, payment or stock was added.');
    expect(api.write).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'confirm',
        purpose: 'order_confirmation',
        checkedSource: true,
      }),
    );
    expect(screen.queryByRole('button', { name: 'Receive items separately' })).toBeNull();
    expect(receive).not.toHaveBeenCalled();
  });
  it('saves an unresolved shipment and explicitly links its original without inventing money or receiving', async () => {
    draft.purpose = 'shipment';
    draft.sourceKind = 'shipment';
    draft.document = {
      ...draft.document,
      document_type: 'unknown',
      invoice_date: null,
      currency: null,
      currency_exponent: null,
      amounts: { subtotal: null, gross: null, paid_amount: null, balance_due: null },
      lines: [{ ...draft.document.lines[0]!, amount: null, quantity: null, unit_price: null }],
      completeness: { ...draft.document.completeness, declared_line_count: 1 },
    };
    vi.mocked(api.targets).mockResolvedValue({
      targets: [
        {
          id,
          measureKind: 'order_commitment',
          amountMinor: '15000',
          currency: 'USD',
          exponent: 2,
          supplier: 'Fixture Supply',
          reference: 'ORDER-1',
          businessDate: '2025-02-28',
          inventoryItemId: null,
          itemName: null,
          category: null,
          unit: null,
          buyerUserId: null,
          allocations: [],
        },
      ],
      next: null,
    });
    render(<PurchaseReviewFlow onCancel={vi.fn()} onReceive={receive} api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: /Fixture Supply.*pending/ }));
    await waitFor(() => expect(screen.getByLabelText('Original order')).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Link shipment evidence' })).toBeDisabled();
    expect(screen.getByText(/Unknown amounts and dates stay unknown/)).toBeVisible();
    expect(screen.queryByLabelText(/Line amount/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save for later' }));
    await waitFor(() =>
      expect(api.write).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'save',
          purpose: 'shipment',
        }),
      ),
    );
    expect(draft.state).toBe('pending');
    fireEvent.change(screen.getByLabelText('Original order'), { target: { value: id } });
    fireEvent.click(screen.getByLabelText(/I checked this shipment/));
    fireEvent.click(screen.getByRole('button', { name: 'Link shipment evidence' }));
    await screen.findByText(
      'Shipment evidence linked. Receipt, payment, arrival and stock have not changed.',
    );
    expect(draft.choices).toEqual([expect.objectContaining({ financialEventId: id })]);
    expect(draft.document.invoice_date).toBeNull();
    expect(draft.document.amounts.gross).toBeNull();
    expect(screen.getByLabelText('Original order')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Receive items separately' })).toBeNull();
    expect(receive).not.toHaveBeenCalled();
  });
  it('reviews cancellation evidence against a real order choice without presenting order execution or receiving', async () => {
    draft.purpose = 'cancellation';
    draft.sourceKind = 'cancellation';
    draft.document = {
      ...draft.document,
      document_type: 'unknown',
      lines: [{ ...draft.document.lines[0]!, quantity: null, unit_price: null, amount: '-20.00' }],
      amounts: { subtotal: '-20.00', gross: '-20.00', paid_amount: null, balance_due: null },
      completeness: { ...draft.document.completeness, declared_line_count: 1 },
    };
    vi.mocked(api.targets).mockResolvedValue({
      targets: [
        {
          id,
          measureKind: 'order_commitment',
          amountMinor: '15000',
          currency: 'USD',
          exponent: 2,
          supplier: 'Fixture Supply',
          reference: 'ORDER-1',
          businessDate: '2025-02-28',
          inventoryItemId: null,
          itemName: null,
          category: null,
          unit: null,
          buyerUserId: null,
          allocations: [],
        },
      ],
      next: null,
    });
    render(<PurchaseReviewFlow onCancel={vi.fn()} onReceive={receive} api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: /Fixture Supply.*pending/ }));
    await waitFor(() => expect(screen.getByLabelText('Original order')).toBeEnabled());
    expect(api.targets).toHaveBeenCalledWith(id, 'order_commitment');
    const confirm = screen.getByRole('button', { name: 'Record cancellation evidence' });
    expect(confirm).toBeDisabled();
    expect(screen.getByText(/does not cancel an order with a supplier/)).toBeVisible();
    fireEvent.change(screen.getByLabelText('Original order'), { target: { value: id } });
    fireEvent.click(screen.getByLabelText(/I checked this purchase/));
    fireEvent.click(confirm);
    await screen.findByText(
      'Cancellation evidence recorded. The commitment was reduced; purchases, payments and stock have not changed.',
    );
    expect(api.write).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'confirm',
        purpose: 'cancellation',
        checkedSource: true,
        choices: [expect.objectContaining({ financialEventId: id })],
      }),
    );
    expect(screen.queryByRole('button', { name: 'Receive items separately' })).toBeNull();
    expect(receive).not.toHaveBeenCalled();
  });
  it('requires a linked original for credit review and never offers financial receiving', async () => {
    draft.document = {
      ...draft.document,
      document_type: 'credit_note',
      lines: [{ ...draft.document.lines[0]!, quantity: null, unit_price: null, amount: '-20.00' }],
      amounts: { subtotal: '-20.00', gross: '-20.00', paid_amount: null, balance_due: null },
      completeness: { ...draft.document.completeness, declared_line_count: 1 },
    };
    vi.mocked(api.targets).mockResolvedValue({
      targets: [
        {
          id,
          measureKind: 'verified_purchase',
          amountMinor: '12000',
          currency: 'USD',
          exponent: 2,
          supplier: 'Fixture Supply',
          reference: 'BILL',
          businessDate: '2025-01-01',
          inventoryItemId: null,
          itemName: 'Gloves',
          category: null,
          unit: null,
          buyerUserId: null,
          allocations: [],
        },
      ],
      next: null,
    });
    render(<PurchaseReviewFlow onCancel={vi.fn()} onReceive={receive} api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: /Fixture Supply.*pending/ }));
    await screen.findByRole('heading', { name: 'Link the original financial records' });
    await waitFor(() => expect(screen.getAllByLabelText('Original purchase')[0]).toBeEnabled());
    fireEvent.change(screen.getAllByLabelText('Original purchase')[0]!, { target: { value: id } });
    fireEvent.click(screen.getByLabelText(/I checked this purchase/));
    fireEvent.click(screen.getByRole('button', { name: 'Record supplier credit' }));
    await screen.findByText('Supplier credit recorded. No payment or stock changed.');
    expect(api.write).toHaveBeenCalledWith(
      expect.objectContaining({ choices: [expect.objectContaining({ financialEventId: id })] }),
    );
    expect(screen.queryByRole('button', { name: 'Receive items separately' })).toBeNull();
    expect(receive).not.toHaveBeenCalled();
  });
  it('keeps payment evidence off by default and persists explicit acknowledgment only', async () => {
    draft.document = { ...draft.document, document_type: 'statement' };
    render(<PurchaseReviewFlow onCancel={vi.fn()} onReceive={receive} api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: /Fixture Supply.*pending/ }));
    const payment = await screen.findByRole('button', { name: 'Record payment evidence' });
    fireEvent.click(screen.getByLabelText(/I checked this purchase/));
    expect(payment).toBeDisabled();
    expect(screen.getByLabelText(/I verified actual payment/)).not.toBeChecked();
    fireEvent.click(screen.getByLabelText(/I verified actual payment/));
    expect(payment).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save for later' }));
    await screen.findByText('Saved for later. This draft is excluded from verified spend.');
    expect(api.write).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'save', paymentEvidenceChecked: true }),
    );
    expect(screen.getByLabelText(/I verified actual payment/)).toBeChecked();
    fireEvent.change(screen.getByLabelText('gross', { exact: true }), {
      target: { value: '110.00' },
    });
    expect(screen.getByLabelText(/I verified actual payment/)).not.toBeChecked();
    expect(payment).toBeDisabled();
  });
  it('reloads financial originals when a statement changes from payment to refund', async () => {
    draft.document = { ...draft.document, document_type: 'statement' };
    render(<PurchaseReviewFlow onCancel={vi.fn()} onReceive={receive} api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: /Fixture Supply.*pending/ }));
    await waitFor(() => expect(api.targets).toHaveBeenCalledWith(id, 'verified_purchase'));
    fireEvent.change(screen.getByLabelText('gross', { exact: true }), {
      target: { value: '-20.00' },
    });
    await waitFor(() => expect(api.targets).toHaveBeenCalledWith(id, 'cash_settlement'));
    await waitFor(() => expect(screen.getAllByLabelText('Original payment')[0]).toBeEnabled());
    expect(screen.queryByLabelText('Original purchase')).toBeNull();
    expect(screen.getByLabelText(/I verified actual payment/)).not.toBeChecked();
  });
  it('keeps eleven lines collapsed with source visible and only one product decision open', async () => {
    await resume();
    expect(screen.getByLabelText('Original source')).toBeVisible();
    const details = screen.getByText('11 matched lines — review or correct').closest('details');
    expect(details).not.toHaveAttribute('open');
    expect(screen.getByRole('button', { name: 'Confirm purchase' })).toBeDisabled();
    expect(api.write).not.toHaveBeenCalled();
    expect(receive).not.toHaveBeenCalled();
  });
  it('persists decisions then requires a separate receiving action', async () => {
    await resume();
    chooseUnallocated();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm purchase' }));
    await screen.findByText('Purchase confirmed. Stock and payment have not changed.');
    expect(receive).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Receive items separately' }));
    expect(receive).toHaveBeenCalledWith(draft.document);
    expect(api.write).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'confirm',
        choices: [expect.objectContaining({ lineId: '12', inventoryItemId: null })],
      }),
    );
  });
  it('failed save never reports saved and retry retains the exact request', async () => {
    await resume();
    vi.mocked(api.write).mockRejectedValueOnce(new Error('Permission denied'));
    fireEvent.click(screen.getByRole('button', { name: 'Save for later' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Permission denied');
    expect(screen.queryByText(/Saved for later\./)).toBeNull();
    await waitFor(() => expect(alert).toHaveFocus());
    fireEvent.click(screen.getByRole('button', { name: 'Save for later' }));
    await screen.findByText('Saved for later. This draft is excluded from verified spend.');
    expect(vi.mocked(api.write).mock.calls[0]![0]).toEqual(vi.mocked(api.write).mock.calls[1]![0]);
  });
  it('duplicate offers explicit linking and separate-purchase decisions', async () => {
    await resume();
    chooseUnallocated();
    vi.mocked(api.write).mockImplementationOnce((input) =>
      Promise.resolve({
        ...draft,
        state: 'needs_review',
        checkedSource: true,
        choices: 'choices' in input ? input.choices : [],
        result: {
          candidates: [
            {
              claimId: id,
              identity: {
                supplier: 'Fixture Supply',
                businessDate: '2025-02-28',
                reference: 'INV-1',
                currency: 'USD',
                exponent: 2,
                grossMinor: '12000',
              },
            },
          ],
        },
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Confirm purchase' }));
    await screen.findByRole('heading', { name: 'Possible duplicate' });
    expect(screen.getByRole('button', { name: 'Link to this purchase' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'This is a separate purchase' }));
    await waitFor(() =>
      expect(api.write).toHaveBeenLastCalledWith(
        expect.objectContaining({ distinctPurchase: true, linkClaimId: null }),
      ),
    );
  });
  it('rejection is distinct and never offers receiving', async () => {
    await resume();
    fireEvent.click(screen.getByRole('button', { name: 'Reject document' }));
    await screen.findByText('Document rejected. Nothing was posted.');
    expect(screen.queryByRole('button', { name: 'Receive items separately' })).toBeNull();
  });
  it('persists an optional order amount without dropping the resolved product and clears stale source acknowledgment', async () => {
    const order = {
      id,
      measureKind: 'order_commitment' as const,
      amountMinor: '15000',
      currency: 'USD',
      exponent: 2,
      supplier: 'Fixture Supply',
      reference: 'ORDER-1',
      businessDate: '2025-02-27',
      inventoryItemId: fixture.products[0]!.id,
      canonicalItemId: fixture.products[0]!.canonicalItemId,
      itemName: fixture.products[0]!.name,
      unit: 'each',
      category: 'meds',
      buyerUserId: null,
      allocations: [],
    };
    vi.mocked(api.targets).mockResolvedValue({ targets: [order], next: null });
    await resume();
    chooseUnallocated();
    fireEvent.click(screen.getByText('Match a recorded order (optional)', { selector: 'summary' }));
    const section = await screen.findByRole('region', { name: 'Recorded order links' });
    await waitFor(() =>
      expect(within(section).getAllByLabelText('Recorded order')[0]).toBeEnabled(),
    );
    fireEvent.change(within(section).getAllByLabelText('Recorded order')[0]!, {
      target: { value: id },
    });
    expect(screen.getByLabelText(/I checked this purchase/)).not.toBeChecked();
    fireEvent.change(within(section).getByLabelText('Amount applied to this order (USD)'), {
      target: { value: '5.00' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save for later' }));
    await waitFor(() => expect(api.write).toHaveBeenCalledTimes(1));
    const saved = vi.mocked(api.write).mock.calls[0]![0];
    if (saved.action !== 'save') throw Error('Expected saved review');
    expect(saved.choices).toContainEqual({
      lineId: '1',
      inventoryItemId: fixture.products[0]!.id,
      numerator: '1',
      denominator: '1',
      financialEventId: id,
      orderAmount: '5.00',
    });
    expect(receive).not.toHaveBeenCalled();
  });
  it('allows partial edits without crashing and never treats blank money as zero', async () => {
    await resume();
    fireEvent.change(screen.getByLabelText('gross', { exact: true }), { target: { value: '' } });
    expect(screen.getByRole('heading', { name: /Gross unknown/ })).toBeVisible();
    fireEvent.change(screen.getByLabelText('Total source pages'), { target: { value: '0' } });
    expect(screen.getByText('Complete the source fields before saving.')).toBeVisible();
  });
  it('upload creates a pending draft and reuses capture on a lost save response', async () => {
    render(<PurchaseReviewFlow onCancel={vi.fn()} onReceive={receive} api={api} />);
    await screen.findByRole('button', { name: /Fixture Supply.*pending/ });
    vi.mocked(api.write).mockRejectedValueOnce(new Error('Network unavailable'));
    fireEvent.change(screen.getByLabelText('Invoice or receipt'), {
      target: { files: [new File(['fixture'], 'invoice.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Upload for purchase review' }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Upload for purchase review' }));
    await screen.findByText('Draft saved. Check the source before confirming a purchase.');
    expect(api.extract).toHaveBeenCalledTimes(1);
    expect(api.write).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.write).mock.calls[0]![0]).toEqual(vi.mocked(api.write).mock.calls[1]![0]);
    expect(receive).not.toHaveBeenCalled();
  });
  it('reuses the saved draft when its follow-up load fails', async () => {
    render(<PurchaseReviewFlow onCancel={vi.fn()} onReceive={receive} api={api} />);
    await screen.findByRole('button', { name: /Fixture Supply.*pending/ });
    vi.mocked(api.load).mockRejectedValueOnce(new Error('Saved review temporarily unavailable'));
    fireEvent.change(screen.getByLabelText('Invoice or receipt'), {
      target: { files: [new File(['fixture'], 'invoice.pdf', { type: 'application/pdf' })] },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Upload for purchase review' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Saved review temporarily unavailable',
    );
    expect(api.write).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByText('Draft saved. Check the source before confirming a purchase.'),
    ).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Upload for purchase review' }));
    await screen.findByText('Draft saved. Check the source before confirming a purchase.');
    expect(api.extract).toHaveBeenCalledTimes(1);
    expect(api.write).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.write).mock.calls[0]![0]).toEqual(vi.mocked(api.write).mock.calls[1]![0]);
    expect(api.load).toHaveBeenCalledTimes(2);
    expect(draft.state).toBe('pending');
    expect(receive).not.toHaveBeenCalled();
  });
});
