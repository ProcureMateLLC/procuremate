'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useMounted } from '@/components/shared/use-mounted';
import {
  buyAgainReason,
  repeatPreferenceSchema,
  type BuyAgainLine,
  type RepeatPreference,
} from '@/lib/buy/buy-again';
import { formatSpendMoney } from '@/lib/reports/spend-metrics';
import { safeHttpUrl } from '@/lib/buy/safe-url';
import { ProductImage } from './product-image';

/** Verified repeat purchases. Preferences affect only the current operator. */
export function BuyAgainList({
  lines,
  onAdd,
  inCart,
  canPurchase = true,
  buyerScope = 'team',
  onScopeChange,
}: {
  lines: BuyAgainLine[];
  canPurchase?: boolean;
  onAdd: (line: BuyAgainLine) => void;
  inCart: (inventoryItemId: string) => number;
  buyerScope?: 'team' | 'buyer';
  onScopeChange?: (scope: 'team' | 'buyer') => void;
}) {
  const router = useRouter();
  const mounted = useMounted();
  const [showHidden, setShowHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<Map<string, RepeatPreference['preference']>>(new Map());
  const effective = lines
    .map((line) => {
      const preference = saved.get(line.productId);
      return preference
        ? { ...line, hidden: preference === 'hidden', pinned: preference === 'pinned' }
        : line;
    })
    .sort((a, b) => Number(b.pinned) - Number(a.pinned));
  const visible = effective.filter((line) => (showHidden ? line.hidden : !line.hidden));
  async function save(line: BuyAgainLine, preference: RepeatPreference['preference']) {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/buy/repeat-preference', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ productId: line.productId, preference }),
      });
      const body: unknown = await response.json();
      if (
        !response.ok ||
        !body ||
        typeof body !== 'object' ||
        !('ok' in body) ||
        body.ok !== true ||
        !('data' in body)
      )
        throw new Error('save');
      const receipt = repeatPreferenceSchema.parse(body.data);
      if (receipt.productId !== line.productId || receipt.preference !== preference)
        throw new Error('scope');
      setSaved((old) => new Map(old).set(line.productId, preference));
      router.refresh();
    } catch {
      setError('Preference could not be saved. Your previous setting is unchanged. Try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="restock-again">
      <div className="restock-heading-row">
        {onScopeChange ? (
          <label>
            Purchase history{' '}
            <select
              aria-label="Purchase history scope"
              value={buyerScope}
              disabled={!mounted || busy}
              onChange={(event) => onScopeChange(event.target.value === 'buyer' ? 'buyer' : 'team')}
            >
              <option value="team">Team purchases</option>
              <option value="buyer">My verified purchases</option>
            </select>
          </label>
        ) : (
          <span>{buyerScope === 'buyer' ? 'My verified purchases' : 'Team purchases'}</span>
        )}
        <button
          type="button"
          className="pm-btn is-sm"
          disabled={!mounted}
          onClick={() => setShowHidden(!showHidden)}
        >
          {showHidden ? 'Show purchases' : 'Manage hidden'}
        </button>
      </div>
      {error ? <p role="alert">{error}</p> : null}
      {visible.length === 0 ? (
        <div className="pm-card restock-empty">
          <strong>
            {showHidden ? 'No hidden purchases' : 'No eligible verified purchases yet'}
          </strong>
          <span>
            {showHidden
              ? 'Hide a product to remove it from your usual purchases.'
              : 'Confirm a purchase with an exact product and permission to use it for recommendations.'}
          </span>
        </div>
      ) : (
        visible.map((line) => {
          const count = inCart(line.inventoryItemId);
          const href = safeHttpUrl(line.sourceUrl ?? line.vendorWebsite);
          return (
            <div key={line.productId} className="restock-again-row">
              <span className="rcard-thumb restock-store-photo">
                <ProductImage
                  name={line.displayName}
                  category={null}
                  productUrl={safeHttpUrl(line.sourceUrl)}
                />
              </span>
              <div className="restock-again-copy">
                <strong>
                  {line.displayName}
                  {line.pinned ? ' · Pinned' : ''}
                </strong>
                <span>
                  {buyAgainReason(line)}
                  {line.vendorName ? ' · ' + line.vendorName : ''}
                </span>
                <a
                  className="restock-again-link"
                  href={
                    '/reports/spend?period=custom&start=0001-01-01&end=' +
                    line.lastOrderedAt.slice(0, 10) +
                    '&product=' +
                    line.productId
                  }
                >
                  Review purchase evidence
                </a>
              </div>
              <div className="restock-again-qty">
                {line.lastPurchase
                  ? formatSpendMoney(line.lastPurchase) + ' recorded total'
                  : 'Latest amount not comparable'}
                <div>
                  {line.quantity === null || line.unit === null
                    ? 'Quantity or unit unknown'
                    : line.quantity + ' ' + line.unit}
                </div>
              </div>
              {href ? (
                <a
                  className="restock-again-link"
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  View
                </a>
              ) : null}
              {canPurchase ? (
                <>
                  <button
                    type="button"
                    className="pm-btn is-sm"
                    disabled={!mounted || busy}
                    onClick={() => {
                      void save(line, line.hidden ? 'normal' : line.pinned ? 'normal' : 'pinned');
                    }}
                  >
                    {line.hidden ? 'Restore' : line.pinned ? 'Unpin' : 'Pin'}
                  </button>
                  {!line.hidden ? (
                    <>
                      <button
                        type="button"
                        className="pm-btn is-sm"
                        disabled={!mounted || busy}
                        onClick={() => {
                          void save(line, 'hidden');
                        }}
                      >
                        Hide
                      </button>
                      <button
                        type="button"
                        className="pm-btn is-sm is-primary"
                        disabled={!mounted}
                        onClick={() => onAdd(line)}
                      >
                        {count > 0 ? 'In cart (' + count + ')' : 'Buy again'}
                      </button>
                    </>
                  ) : null}
                </>
              ) : null}
            </div>
          );
        })
      )}
    </div>
  );
}
