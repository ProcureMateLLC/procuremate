'use client';
import { useEffect, useState } from 'react';
import type { InvoiceDocumentV2 } from '@procuremate/shared-types';
import type { PurchaseReviewApi } from '@/lib/invoices/purchase-review-client';
import {
  resolveReviewLines,
  type ReviewChoice,
  type ReviewContext,
} from '@/lib/invoices/purchase-review';
import {
  formatFinancialAmount,
  needsExplicitRefundAllocation,
  type ReviewFinancialTarget,
} from '@/lib/invoices/purchase-review-financial';
import { PurchaseReviewRefundAllocations } from './purchase-review-refund-allocations';
const NO_TARGETS: ReviewFinancialTarget[] = [];

export function PurchaseReviewFinancial({
  id,
  document,
  choices,
  selected = NO_TARGETS,
  api,
  disabled,
  onDocument,
  onChoices,
  orderContext,
  cancellation = false,
  shipment = false,
}: {
  id: string;
  document: InvoiceDocumentV2;
  choices: ReviewChoice[];
  selected?: ReviewFinancialTarget[];
  api: PurchaseReviewApi;
  disabled: boolean;
  onDocument: (document: InvoiceDocumentV2) => void;
  onChoices: (choices: ReviewChoice[]) => void;
  orderContext?: ReviewContext;
  cancellation?: boolean;
  shipment?: boolean;
}) {
  const order = !!orderContext;
  const kind =
    order || cancellation || shipment
      ? 'order_commitment'
      : document.document_type === 'statement' && document.amounts.gross?.startsWith('-')
        ? 'cash_settlement'
        : 'verified_purchase';
  const [targets, setTargets] = useState<ReviewFinancialTarget[]>(selected);
  const [query, setQuery] = useState('');
  const [next, setNext] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const orderRows = new Map(
    orderContext
      ? resolveReviewLines(document, choices, orderContext.mappings, orderContext.products).map(
          (row) => [row.line.id, row],
        )
      : [],
  );
  useEffect(() => {
    let active = true;
    void api
      .targets(id, kind)
      .then((result) => {
        if (!active) return;
        setTargets([
          ...selected.filter((s) => !result.targets.some((t) => t.id === s.id)),
          ...result.targets,
        ]);
        setNext(result.next);
        setError(null);
      })
      .catch((problem: unknown) => {
        if (active)
          setError(problem instanceof Error ? problem.message : 'Financial records unavailable.');
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [api, id, kind, selected]);
  async function search(after?: string) {
    setBusy(true);
    setError(null);
    try {
      const result = await api.targets(id, kind, query, after);
      setTargets((prior) => [
        ...prior.filter(
          (p) =>
            (!!after || choices.some((c) => c.financialEventId === p.id)) &&
            !result.targets.some((t) => t.id === p.id),
        ),
        ...result.targets,
      ]);
      setNext(result.next);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'Financial records unavailable.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label={order ? 'Recorded order links' : 'Financial evidence links'}>
      <h3>
        {order
          ? 'Match a recorded order (optional)'
          : shipment
            ? 'Match the shipment to its original order'
            : cancellation
              ? 'Match the original order'
              : 'Link the original financial records'}
      </h3>
      <p>
        {order
          ? 'Select an existing commitment and enter the part of this invoice line that fulfills it. Original amounts are shown; remaining amounts are checked when you confirm. This records no new order, payment or stock.'
          : shipment
            ? 'Link this document to its original order. Unknown amounts and dates stay unknown. A shipment notice does not prove receipt, payment or an arrival date, and this action changes no stock or order status.'
            : cancellation
              ? 'Enter the supported cancelled amount as a negative amount and select its original order. The remaining commitment is checked when you confirm. This records evidence only; it does not cancel an order with a supplier or change purchases, payments or stock.'
              : 'Each line applies its exact amount to the selected record. Credits do not prove a refund. Payments and refunds do not change stock.'}
      </p>
      <label>
        Find original financial records
        <input
          className="pm-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          maxLength={100}
          disabled={busy || disabled}
        />
      </label>
      <button
        className="pm-btn"
        type="button"
        disabled={busy || disabled}
        onClick={() => void search()}
      >
        Find financial records
      </button>
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">Loading financial records…</p>}
      {!busy && !error && !targets.length && (
        <p>
          {order
            ? 'No recorded orders found. Leave these links empty to record this purchase without an order match.'
            : cancellation || shipment
              ? 'No recorded orders found. Record the original order evidence, then reload this review.'
              : 'No eligible records found. Confirm the original purchase or import its evidence, then reload this review.'}
        </p>
      )}
      {document.lines.map((line) => {
        const choice = choices.find((c) => c.lineId === line.id);
        const payment =
          kind === 'cash_settlement'
            ? targets.find((t) => t.id === choice?.financialEventId)
            : undefined;
        const resolved = orderRows.get(line.id);
        const replace = (update: Partial<ReviewChoice>) =>
          onChoices([
            ...choices.filter((c) => c.lineId !== line.id),
            {
              lineId: line.id,
              inventoryItemId: resolved?.product?.id ?? null,
              numerator: resolved?.ratio?.numerator ?? '',
              denominator: resolved?.ratio?.denominator ?? '',
              ...choice,
              ...update,
            },
          ]);
        return (
          <fieldset
            key={line.id}
            disabled={disabled || busy || (order && !!resolved?.issue)}
            className="purchase-review-line"
          >
            <legend>{line.description}</legend>
            {order && resolved?.issue && (
              <p>
                Resolve the product or explicitly keep this line unallocated before matching an
                order.
              </p>
            )}
            {!order && !shipment && (
              <label>
                Line amount ({document.currency ?? 'currency unknown'})
                <input
                  className="pm-input"
                  inputMode="decimal"
                  value={line.amount ?? ''}
                  onChange={(e) => {
                    onDocument({
                      ...document,
                      lines: document.lines.map((l) =>
                        l.id === line.id ? { ...l, amount: e.target.value || null } : l,
                      ),
                    });
                    onChoices(choices.filter((c) => c.lineId !== line.id));
                  }}
                />
              </label>
            )}
            <label>
              {order
                ? 'Recorded order'
                : cancellation || shipment
                  ? 'Original order'
                  : kind === 'cash_settlement'
                    ? 'Original payment'
                    : 'Original purchase'}
              <select
                className="pm-input"
                value={choice?.financialEventId ?? ''}
                onChange={(e) =>
                  replace({
                    financialEventId: e.target.value || null,
                    ...(kind === 'cash_settlement'
                      ? { refundAllocations: [], refundUnallocatedAmount: '' }
                      : {}),
                    ...(order ? { orderAmount: '' } : {}),
                  })
                }
              >
                <option value="">{order ? 'No order match' : 'Choose the original record'}</option>
                {targets
                  .filter((t) => t.measureKind === kind)
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.supplier} · {t.reference ?? 'No reference'} · {t.businessDate} ·{' '}
                      {t.itemName ?? 'Unallocated'} · {t.currency}{' '}
                      {formatFinancialAmount(t.amountMinor, t.exponent)}
                    </option>
                  ))}
              </select>
            </label>
            {order && choice?.financialEventId && (
              <label>
                Amount applied to this order ({document.currency ?? 'currency unknown'})
                <input
                  className="pm-input"
                  inputMode="decimal"
                  value={choice.orderAmount ?? ''}
                  maxLength={80}
                  placeholder="Enter the exact allocated amount"
                  onChange={(e) => replace({ orderAmount: e.target.value })}
                />
              </label>
            )}
            {kind === 'cash_settlement' && (
              <p>
                Choose the purchases and any unallocated portion supported by the refund evidence. A
                fully allocated single-purchase payment keeps its original link. Unallocated
                payments stay unallocated.
              </p>
            )}
            {payment && needsExplicitRefundAllocation(payment) && (
              <PurchaseReviewRefundAllocations
                reviewId={id}
                payment={payment}
                allocations={choice?.refundAllocations ?? []}
                unallocatedAmount={choice?.refundUnallocatedAmount ?? ''}
                onUnallocatedChange={(refundUnallocatedAmount) =>
                  replace({ refundUnallocatedAmount })
                }
                api={api}
                onChange={(refundAllocations) => replace({ refundAllocations })}
              />
            )}
          </fieldset>
        );
      })}
      {next && (
        <button
          className="pm-btn"
          type="button"
          disabled={disabled || busy}
          onClick={() => void search(next)}
        >
          More financial records
        </button>
      )}
    </section>
  );
}
