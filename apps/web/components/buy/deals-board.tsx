'use client';

import type { DealsBoard as DealsBoardModel, DealItem } from '@/lib/buy/deals';

/**
 * Deals — which prices actually moved, and what is worth a look.
 *
 * Every row states its reason, because "save money" with no anchor is the thing
 * the hero's single aggregate figure was already doing badly, and when its price
 * is from (dated on the server, never in this render). Nothing here is
 * urgent by construction: `buildDealsBoard` excludes anything already Critical,
 * Low or Reorder, which is what makes this browsing rather than a second queue.
 */
export function DealsBoard({
  board,
  onAdd,
  inCart,
  canPurchase = true,
  onOrder = () => false,
}: {
  board: DealsBoardModel;
  canPurchase?: boolean;
  onOrder?: (productKey: string) => boolean;
  onAdd: (item: DealItem) => void;
  inCart: (productKey: string) => number;
}) {
  if (board.groups.length === 0) {
    return (
      <div className="pm-card restock-empty">
        <strong>No deals right now</strong>
        <span>
          Nothing has dropped below what you usually pay. We&apos;ll surface it here when it does.
        </span>
      </div>
    );
  }

  return (
    <div className="restock-deals">
      {board.groups.map((group) => (
        <section key={group.key} className="restock-deal-group">
          <div className="restock-deal-head">
            <h3>{group.title}</h3>
            <p>{group.blurb}</p>
          </div>
          <div className="restock-deal-rows">
            {group.items.map((item) => {
              const count = inCart(item.productKey);
              return (
                <div key={item.productKey} className="restock-deal-row">
                  <div className="restock-deal-copy">
                    <strong>
                      {item.displayName}
                      {/* A null card means we do not stock it — say so plainly
                          rather than letting it look like existing inventory. */}
                      {item.card === null ? (
                        <span className="pm-pill is-aqua">Not stocked</span>
                      ) : null}
                    </strong>
                    <span>{item.reason}</span>
                    {/* An old price can still be a deal; it just says so. */}
                    {item.priceDateLabel !== null ? <span>{item.priceDateLabel}</span> : null}
                  </div>
                  {item.currentPrice !== null ? (
                    <div className="restock-deal-price">${item.currentPrice.toFixed(2)}</div>
                  ) : null}
                  {onOrder(item.productKey) ? (
                    <span className="pm-pill is-aqua">On the way</span>
                  ) : canPurchase ? (
                    <button
                      type="button"
                      className="pm-btn is-sm is-primary"
                      onClick={() => onAdd(item)}
                    >
                      {count > 0 ? `In cart (${count})` : 'Add to cart'}
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
