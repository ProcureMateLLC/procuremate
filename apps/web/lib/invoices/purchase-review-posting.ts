import 'server-only';
import { allocateMinor, decimalToMinor } from '@procuremate/shared-types';
import {
  purchaseConfirmationSchema,
  type PurchaseConfirmationCommand,
} from '@/lib/purchasing/purchase-confirmation';
import {
  PURCHASE_CONTRACT_VERSION,
  type PurchaseEvidenceInput,
} from '@/lib/purchasing/purchase-evidence';
import {
  needsExplicitRefundAllocation,
  originalUnallocatedMinor,
  type ReviewFinancialTarget,
} from './purchase-review-financial';
import {
  resolveReviewLines,
  reviewDocument,
  type ReviewContext,
  type ReviewRequest,
} from './purchase-review';

export class PurchaseReviewProblem extends Error {}

/** Shipment matching records an evidence association, never a financial or stock fact. */
export function validateShipmentReview(
  context: ReviewContext,
  input: Extract<ReviewRequest, { action: 'confirm' }>,
  targets: ReviewFinancialTarget[],
): void {
  const document = reviewDocument(input.document);
  const problem = (message: string): never => {
    throw new PurchaseReviewProblem(message);
  };
  if ((input.purpose ?? context.draft.purpose) !== 'shipment' || !input.checkedSource)
    problem('Check the shipment evidence against its original source.');
  if (
    !document.vendor_name?.trim() ||
    document.trust.completeness !== 'complete' ||
    document.unsupported_fields.length
  )
    problem('Check the supplier, all pages and unresolved source fields before linking.');
  if (
    ['credit_note', 'statement'].includes(document.document_type) ||
    input.linkClaimId ||
    input.distinctPurchase
  )
    problem('Shipment matching cannot post or link a financial decision.');
  if (
    !document.lines.length ||
    input.choices.length !== document.lines.length ||
    new Set(input.choices.map((c) => c.lineId)).size !== input.choices.length ||
    input.choices.some((c) => !document.lines.some((line) => line.id === c.lineId))
  )
    problem('Select the original order for every shipment line.');
  for (const choice of input.choices) {
    const original = targets.find((t) => t.id === choice.financialEventId);
    if (original?.measureKind !== 'order_commitment' || BigInt(original.amountMinor) <= 0n)
      return problem('Select an available original order for every shipment line.');
    if (original.supplier.trim().toLowerCase() !== document.vendor_name!.trim().toLowerCase())
      problem('Original order and shipment supplier must match.');
    if (document.currency !== null && document.currency !== original.currency)
      problem('Known shipment currency must match the original order.');
    if (choice.inventoryItemId && choice.inventoryItemId !== original.inventoryItemId)
      problem('Shipment product must match the selected original order.');
    if (choice.orderAmount || choice.refundAllocations?.length || choice.refundUnallocatedAmount)
      problem('Shipment evidence cannot allocate financial amounts or refunds.');
  }
}

/** Build the existing P05 command. No purchase, payment or stock is executed here. */
export function buildReviewPosting(
  context: ReviewContext,
  input: Extract<ReviewRequest, { action: 'confirm' }>,
  targets: ReviewFinancialTarget[] = [],
): PurchaseConfirmationCommand {
  const document = reviewDocument(input.document);
  const problem = (message: string): never => {
    throw new PurchaseReviewProblem(message);
  };
  const purpose = input.purpose ?? context.draft.purpose ?? 'financial_document';
  if (purpose === 'shipment')
    problem('This notice needs separate reconciliation. Save it without posting a purchase.');
  const order = purpose === 'order_confirmation';
  const cancellation = purpose === 'cancellation';
  const financial =
    cancellation ||
    (!order &&
      (document.document_type === 'credit_note' || document.document_type === 'statement'));
  const cash = !order && !cancellation && document.document_type === 'statement';
  if ((order || cancellation) && ['credit_note', 'statement'].includes(document.document_type))
    problem('Check the document type before recording an order commitment.');
  if (
    !order &&
    !cancellation &&
    !['invoice', 'receipt', 'credit_note', 'statement'].includes(document.document_type)
  )
    problem(
      'Save this document for reconciliation. Confirm purchase accepts invoices and receipts; a statement or credit must be linked to its original financial facts.',
    );
  if (cash && !input.paymentEvidenceChecked)
    problem(
      'Check actual payment evidence against its original financial facts. A statement balance or invoice paid field is not a payment.',
    );
  if (
    !document.vendor_name ||
    !document.invoice_date ||
    !document.currency ||
    document.currency_exponent === null ||
    document.amounts.gross === null
  )
    problem('Check the supplier, original date, currency and gross total against the source.');
  if (
    !input.checkedSource ||
    document.trust.completeness !== 'complete' ||
    document.unsupported_fields.length
  )
    problem('Check all pages and unresolved source fields before confirming.');
  if (document.trust.arithmetic === 'mismatch' || document.trust.arithmetic === 'unsupported')
    problem('Resolve the source amount differences before confirming.');
  const exponent = document.currency_exponent!;
  const minor = (value: string | null): string => {
    if (value === null)
      return problem('A line or adjustment amount is unknown. Enter the printed amount.');
    try {
      return decimalToMinor(value, exponent);
    } catch {
      return problem('An amount cannot be represented exactly in this currency.');
    }
  };
  const grossMinor = minor(document.amounts.gross);
  const lines = financial
    ? document.lines.map((line) => ({
        line,
        product: null,
        quantity: null,
        ratio: null,
        issue: null,
      }))
    : resolveReviewLines(document, input.choices, context.mappings, context.products);
  if (!lines.length || lines.some((entry) => entry.issue))
    problem('Resolve each unmatched product or explicitly keep it unallocated.');
  if (
    new Set(input.choices.map((entry) => entry.lineId)).size !== input.choices.length ||
    input.choices.some((entry) => !document.lines.some((line) => line.id === entry.lineId))
  )
    problem('Reload the review; its line decisions do not match the document.');
  const amounts = lines.map(({ line }) => ({ id: line.id, weight: minor(line.amount) }));
  if (!financial && (BigInt(grossMinor) < 0n || amounts.some((entry) => BigInt(entry.weight) < 0n)))
    problem(
      'A credit must be reconciled with its original financial fact. Save it for reconciliation.',
    );
  const distributed = document.adjustments.map((adjustment) => {
    const amount = minor(adjustment.amount);
    try {
      return {
        kind: adjustment.kind === 'discount' ? ('document_discount' as const) : adjustment.kind,
        shares:
          amount === '0'
            ? Object.fromEntries(amounts.map((entry) => [entry.id, '0']))
            : allocateMinor(
                amount,
                amounts.map((entry) => ({
                  ...entry,
                  weight:
                    BigInt(entry.weight) < 0n ? (-BigInt(entry.weight)).toString() : entry.weight,
                })),
              ),
      };
    } catch {
      return problem('A document adjustment needs nonzero, known line amounts for allocation.');
    }
  });
  const links: Extract<PurchaseConfirmationCommand, { action: 'post' }>['links'] = [];
  const buyers = new Set<string | null>();
  const facts = lines.map(
    ({ line, product, quantity, ratio }): PurchaseEvidenceInput['facts'][number] => {
      const lineAmount = minor(line.amount);
      const lineAdjustments = line.adjustments.map((entry) => ({
        kind: entry.kind === 'discount' ? ('line_discount' as const) : entry.kind,
        amountMinor: minor(entry.amount),
      }));
      const adjustments = [
        ...lineAdjustments,
        ...distributed.map((entry) => ({ kind: entry.kind, amountMinor: entry.shares[line.id]! })),
      ];
      const merchandise =
        BigInt(lineAmount) -
        lineAdjustments.reduce((sum, entry) => sum + BigInt(entry.amountMinor), 0n);
      const amount = (
        merchandise + adjustments.reduce((sum, entry) => sum + BigInt(entry.amountMinor), 0n)
      ).toString();
      if (financial) {
        const refund = cash && BigInt(amount) < 0n;
        const amendment = !cash || refund;
        if (!cash && BigInt(amount) >= 0n)
          problem(
            cancellation
              ? 'A cancellation notice needs a negative amount supported by the source before reconciliation.'
              : 'A supplier credit needs its negative financial amount; preserve the original source while checking the sign.',
          );
        if (BigInt(amount) === 0n)
          problem('Select a nonzero financial amount supported by this document.');
        const decision = input.choices.find((choice) => choice.lineId === line.id);
        const selected = decision?.financialEventId;
        const original = targets.find((entry) => entry.id === selected);
        const expectedKind = cancellation
          ? 'order_commitment'
          : refund
            ? 'cash_settlement'
            : 'verified_purchase';
        if (original?.measureKind !== expectedKind || BigInt(original.amountMinor) <= 0n)
          return problem(
            `Select the original ${cancellation ? 'order' : refund ? 'payment' : 'purchase'} for every financial line.`,
          );
        if (original.currency !== document.currency || original.exponent !== exponent)
          problem('Original fact and source currency must match exactly.');
        if (original.supplier.trim().toLowerCase() !== document.vendor_name!.trim().toLowerCase())
          problem('Original fact and source supplier must match.');
        if (
          BigInt(amount) > BigInt(original.amountMinor) ||
          -BigInt(amount) > BigInt(original.amountMinor)
        )
          problem('Financial amount exceeds the selected original fact.');
        const explicitRefund = decision?.refundAllocations ?? [];
        const unallocatedAmount = decision?.refundUnallocatedAmount?.trim();
        if ((explicitRefund.length || unallocatedAmount) && !refund)
          problem('Refund allocations apply only to an actual refund of its original payment.');
        if (refund && (explicitRefund.length || unallocatedAmount)) {
          const seen = new Set<string>();
          let allocated = 0n;
          for (const chosen of explicitRefund) {
            if (seen.has(chosen.targetEventId))
              problem('Choose each purchase allocation only once.');
            seen.add(chosen.targetEventId);
            const originalAllocation = original.allocations.find(
              (a) => a.targetEventId === chosen.targetEventId,
            );
            if (!originalAllocation)
              return problem('Choose only purchase allocations of the original payment.');
            const chosenMinor = BigInt(minor(chosen.amount));
            if (chosenMinor <= 0n)
              problem('Enter a positive refund amount for each selected purchase.');
            if (chosenMinor > BigInt(originalAllocation.amountMinor))
              problem('Refund exceeds its original purchase allocation.');
            allocated += chosenMinor;
            links.push({
              sourceLineId: line.id,
              targetEventId: chosen.targetEventId,
              amountMinor: (-chosenMinor).toString(),
            });
          }
          const unallocated = unallocatedAmount ? BigInt(minor(unallocatedAmount)) : 0n;
          if (unallocated < 0n || unallocated > originalUnallocatedMinor(original))
            problem('Unallocated refund exceeds the original unallocated payment amount.');
          if (allocated + unallocated !== -BigInt(amount))
            problem('Allocate the full refund exactly across its original purchases.');
        }
        // An unallocated cash payment has no purchase allocation to reverse. Its
        // original-event link still bounds the refund in the protected ledger.
        else if (cash && (!refund || original.allocations.length > 0)) {
          let targetEventId = original.id;
          if (refund) {
            if (needsExplicitRefundAllocation(original))
              problem(
                'Choose explicit refund allocations for the original payment and its unallocated portion.',
              );
            const allocation = original.allocations[0];
            if (
              original.allocations.length !== 1 ||
              !allocation ||
              BigInt(allocation.amountMinor) < -BigInt(amount)
            )
              problem(
                'This refund needs an explicit single-purchase original payment allocation. Split payments need separate reconciliation.',
              );
            targetEventId = allocation!.targetEventId;
          }
          links.push({ sourceLineId: line.id, targetEventId, amountMinor: amount });
        }
        buyers.add(amendment ? original.buyerUserId : null);
        return {
          lineId: line.id,
          measureKind: cancellation
            ? 'order_commitment'
            : cash
              ? refund
                ? 'cash_refund'
                : 'cash_settlement'
              : 'supplier_credit',
          money: { amountMinor: amount, currency: document.currency!, exponent },
          amountBasis: cash ? 'cash' : 'gross',
          quantity: null,
          unit: original.unit,
          inventoryItemId: original.inventoryItemId,
          itemName: original.itemName,
          vendorName: original.supplier,
          category: original.category,
          originalEventId: amendment ? original.id : null,
          merchandiseMinor: cash ? null : merchandise.toString(),
          adjustments: cash ? [] : adjustments,
          mapping: null,
          allocations: [
            {
              evidenceLineId: line.id,
              amountMinor: amount,
              quantity: null,
              orderLineId: null,
              inventoryChangeId: null,
            },
          ],
          unallocatedMinor: '0',
        };
      }
      const choice = input.choices.find((entry) => entry.lineId === line.id);
      if (choice?.refundAllocations?.length || choice?.refundUnallocatedAmount)
        problem('Refund allocations apply only to an actual refund of its original payment.');
      if (order && (choice?.financialEventId || choice?.orderAmount))
        problem('A new order cannot fulfill another order. Clear invoice allocation choices.');
      if (choice?.financialEventId) {
        const order = targets.find((entry) => entry.id === choice.financialEventId);
        if (order?.measureKind !== 'order_commitment')
          return problem('Select an available recorded order for this line.');
        if (order.currency !== document.currency || order.exponent !== exponent)
          problem('Recorded order and invoice currency must match exactly.');
        const supplierKey = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();
        if (supplierKey(order.supplier) !== supplierKey(document.vendor_name!))
          problem('Recorded order and invoice supplier must match.');
        if (
          (product || order.inventoryItemId) &&
          (!product ||
            !order.inventoryItemId ||
            order.unit !== product.unit ||
            (order.inventoryItemId !== product.id &&
              order.canonicalItemId !== product.canonicalItemId))
        )
          problem(
            'Recorded order and invoice must identify the same exact product and counting unit.',
          );
        const allocated = minor(choice.orderAmount ?? null);
        if (
          BigInt(allocated) <= 0n ||
          BigInt(allocated) > BigInt(amount) ||
          BigInt(allocated) > BigInt(order.amountMinor)
        )
          problem(
            'Enter a positive order allocation amount within this invoice line and original commitment.',
          );
        links.push({ sourceLineId: line.id, targetEventId: order.id, amountMinor: allocated });
      } else if (choice?.orderAmount) {
        problem('Select the recorded order for the allocation amount, or clear both fields.');
      }
      const mapping =
        product && ratio && line.unit && line.product.sku && line.product.variant
          ? {
              supplier: document.vendor_name!,
              listingId: line.product.sku,
              variant: line.product.variant,
              listingUnit: line.unit,
              trackingUnit: product.unit,
              numerator: ratio.numerator,
              denominator: ratio.denominator,
            }
          : null;
      return {
        lineId: line.id,
        measureKind: order ? ('order_commitment' as const) : ('verified_purchase' as const),
        money: { amountMinor: amount, currency: document.currency!, exponent },
        amountBasis: 'gross' as const,
        quantity: product ? quantity : null,
        unit: product?.unit ?? null,
        inventoryItemId: product?.id ?? null,
        itemName: product?.name ?? line.description.slice(0, 300),
        vendorName: document.vendor_name,
        category: product?.category ?? null,
        originalEventId: null,
        merchandiseMinor: merchandise.toString(),
        adjustments,
        mapping,
        allocations: [
          {
            evidenceLineId: line.id,
            amountMinor: amount,
            quantity: product ? quantity : null,
            orderLineId: null,
            inventoryChangeId: null,
          },
        ],
        unallocatedMinor: '0',
      };
    },
  );
  if (buyers.size > 1)
    problem('These amendments have different original buyers and need separate reconciliation.');
  if (input.linkClaimId && !financial && links.length)
    problem(
      'Linking a duplicate retains the existing purchase allocations. Clear the order match before linking; a new order allocation needs reconciliation of the original purchase.',
    );
  if (cash && new Set(facts.map((fact) => fact.measureKind)).size > 1)
    problem(
      'Review payments and refunds separately. Use the purchase/payment file import for a statement containing multiple transaction kinds.',
    );
  if (
    facts.reduce((sum, entry) => sum + BigInt(entry.money.amountMinor), 0n) !== BigInt(grossMinor)
  )
    problem('Line amounts and adjustments must match the original gross total.');
  return purchaseConfirmationSchema.parse({
    version: 'purchase-confirmation-v1',
    invoiceId: input.id,
    action: 'post',
    identity: {
      supplier: document.vendor_name!,
      reference: document.invoice_number,
      businessDate: document.invoice_date!,
      currency: document.currency!,
      exponent,
      grossMinor,
    },
    distinctPurchase: input.distinctPurchase,
    links,
    purchase: {
      version: PURCHASE_CONTRACT_VERSION,
      source: {
        provider: 'manual',
        connectionId: null,
        objectId: `invoice:${input.id}`,
        revision: '1',
      },
      evidence: {
        documentId: `invoice:${input.id}`,
        invoiceId: input.id,
        documentType:
          order || cancellation ? 'other' : cash ? 'payment_statement' : document.document_type,
        transformVersion: 'purchase-confirmation-v1',
      },
      businessDate: document.invoice_date!,
      occurredAt: null,
      buyerUserId: [...buyers][0] ?? null,
      eligibility: {
        ownAnalytics: true,
        ownPersonalization: false,
        crossOrg: false,
        modelTraining: false,
      },
      facts,
    },
  });
}
