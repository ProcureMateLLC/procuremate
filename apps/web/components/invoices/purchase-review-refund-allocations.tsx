'use client';
import { useEffect, useState } from 'react';
import type { PurchaseReviewApi } from '@/lib/invoices/purchase-review-client';
import type { ReviewChoice } from '@/lib/invoices/purchase-review';
import {
  formatFinancialAmount,
  originalUnallocatedMinor,
  type ReviewFinancialTarget,
} from '@/lib/invoices/purchase-review-financial';

export function PurchaseReviewRefundAllocations({
  reviewId,
  payment,
  allocations,
  unallocatedAmount = '',
  onUnallocatedChange,
  api,
  onChange,
}: {
  reviewId: string;
  payment: ReviewFinancialTarget;
  allocations: NonNullable<ReviewChoice['refundAllocations']>;
  unallocatedAmount?: string;
  onUnallocatedChange?: (amount: string) => void;
  api: Pick<PurchaseReviewApi, 'targets'>;
  onChange: (allocations: NonNullable<ReviewChoice['refundAllocations']>) => void;
}) {
  const [result, setResult] = useState<{
    key: string;
    originals: ReviewFinancialTarget[];
    error: string | null;
  } | null>(null);
  const [retry, setRetry] = useState(0);
  const idsKey = [...new Set(payment.allocations.map((a) => a.targetEventId))].sort().join(',');
  const requestKey = `${reviewId}:${idsKey}:${retry}`;
  useEffect(() => {
    let active = true;
    async function load() {
      const ids = idsKey.split(',');
      const records: ReviewFinancialTarget[] = [];
      // Bound each existing authenticated lookup; never treat a missing page as zero.
      for (let start = 0; start < ids.length; start += 100) {
        if (!active) return;
        const result = await api.targets(
          reviewId,
          'verified_purchase',
          '',
          undefined,
          ids.slice(start, start + 100),
        );
        records.push(...result.targets);
      }
      if (
        ids.some((id) => !records.some((r) => r.id === id && r.measureKind === 'verified_purchase'))
      )
        throw Error(
          'Original purchases are unavailable. Reload them before allocating this refund.',
        );
      if (active) setResult({ key: requestKey, originals: records, error: null });
    }
    void load().catch((problem: unknown) => {
      if (active)
        setResult({
          key: requestKey,
          originals: [],
          error: problem instanceof Error ? problem.message : 'Original purchases unavailable.',
        });
    });
    return () => {
      active = false;
    };
  }, [api, reviewId, idsKey, requestKey]);
  if (result?.key !== requestKey)
    return <p role="status">Loading the purchases paid by this payment…</p>;
  if (result.error)
    return (
      <div>
        <p role="alert">{result.error}</p>
        <button className="pm-btn" type="button" onClick={() => setRetry((n) => n + 1)}>
          Reload original purchases
        </button>
      </div>
    );
  return (
    <section aria-label="Allocate this refund">
      <h4>Which purchases does this refund apply to?</h4>
      <p>
        Enter positive amounts from the refund evidence. Account for the full refund exactly; leave
        unrelated purchases blank. Original allocations are shown below. Remaining amounts are
        checked when you confirm.
      </p>
      {payment.allocations.map((allocation, index) => {
        const original = result.originals.find((r) => r.id === allocation.targetEventId)!;
        const selected = allocations.find((a) => a.targetEventId === allocation.targetEventId);
        return (
          <fieldset key={allocation.targetEventId} className="purchase-review-line">
            <legend>
              Purchase {index + 1}: {original.reference ?? 'No reference'} · {original.businessDate}
            </legend>
            <p>
              {original.supplier} · {original.itemName ?? 'Unallocated product'} · Originally paid{' '}
              {payment.currency} {formatFinancialAmount(allocation.amountMinor, payment.exponent)}
            </p>
            <label>
              Refund for {original.reference ?? `purchase ${index + 1}`} ({payment.currency})
              <input
                className="pm-input"
                inputMode="decimal"
                maxLength={80}
                value={selected?.amount ?? ''}
                onChange={(e) =>
                  onChange([
                    ...allocations.filter((a) => a.targetEventId !== allocation.targetEventId),
                    ...(e.target.value
                      ? [{ targetEventId: allocation.targetEventId, amount: e.target.value }]
                      : []),
                  ])
                }
              />
            </label>
          </fieldset>
        );
      })}
      {originalUnallocatedMinor(payment) > 0n && onUnallocatedChange && (
        <fieldset className="purchase-review-line">
          <legend>Unallocated payment portion</legend>
          <p>
            Originally unallocated: {payment.currency}{' '}
            {formatFinancialAmount(originalUnallocatedMinor(payment).toString(), payment.exponent)}.
            This portion does not change any purchase&apos;s paid amount.
          </p>
          <label>
            Unallocated refund ({payment.currency})
            <input
              className="pm-input"
              inputMode="decimal"
              maxLength={80}
              value={unallocatedAmount}
              onChange={(e) => onUnallocatedChange(e.target.value)}
            />
          </label>
        </fieldset>
      )}
    </section>
  );
}
