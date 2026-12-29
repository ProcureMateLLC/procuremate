'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { ShopCardVM } from '@/lib/buy/shop-card-vm';
import { MAX_PACKS_PER_LINE } from '@/lib/buy/checkout-model';
import { packNoun, packsForUnits } from '@/lib/buy/pack';
import { buildRecDecision } from '@/lib/buy/rec-decision';
import { FindStoreButton } from './find-store-button';
import { ProductImage } from './product-image';
import { RecDecisionBar } from './rec-decision-bar';
import { ReorderByEvidenceList } from './reorder-by-evidence';

export function RestockShopCard({
  vm,
  cartQty,
  integrated,
  onOrder,
  onCompare,
  onQuickAdd,
  onOpenCart,
  onSearchOtherStores,
  onVerifySeller,
  canDecide,
  isSearchTarget = false,
}: {
  vm: ShopCardVM;
  cartQty: number;
  integrated: boolean;
  onOrder: boolean;
  onCompare: () => void;
  onQuickAdd: (qty: number) => void;
  onOpenCart?: () => void;
  /** The store catalogue search for this item, offered when web research can't run. */
  onSearchOtherStores?: () => void;
  /** Clears "verify before ordering" on the quoted seller; offered when that is all that stands in the way. */
  onVerifySeller?: () => Promise<void>;
  canDecide: boolean;
  /** The item an open store search is pricing: its results attach here. */
  isSearchTarget?: boolean;
}) {
  const decision = buildRecDecision(vm);
  const count = vm.stock?.onHand ?? null;
  const verifyCount = !vm.stock || vm.stock.needsVerification;
  const [selectedQty, setSelectedQty] = useState<number | null>(null);
  const [verifying, setVerifying] = useState(false);
  const shortfall = packsForUnits(vm.belowPar, vm.packSize);
  const qty = selectedQty ?? Math.min(MAX_PACKS_PER_LINE, shortfall);
  const atMax = qty >= MAX_PACKS_PER_LINE;
  const unit = packNoun(qty, vm.packSize);
  const inCart = (
    <button
      type="button"
      className="rcard-incart"
      onClick={onOpenCart ?? onCompare}
      aria-label={`${cartQty} in cart — review`}
    >
      ✓ {cartQty} {packNoun(cartQty, vm.packSize)} in order · Review
    </button>
  );
  const head = (
    <>
      <div className="rcard-media">
        <span className="rcard-media-frame">
          <ProductImage
            name={vm.displayName}
            category={vm.category}
            productUrl={vm.productUrl}
            imageUrl={vm.imageUrl ?? null}
          />
        </span>
      </div>
      <div className="rcard-top">
        <h3 className="rcard-name">{vm.displayName}</h3>
        <div className="rcard-stock">
          {onOrder ? (
            <span className="pm-pill is-aqua">On the way</span>
          ) : verifyCount ? (
            <span className="pm-pill is-warn">Count needs checking</span>
          ) : (
            <>
              <span className={`restock-dot is-${vm.urgency}`} aria-hidden />
              <span>
                {vm.belowPar > 0
                  ? `${vm.belowPar} units to restock`
                  : vm.par > 0
                    ? 'At target level'
                    : 'No target set'}
              </span>
            </>
          )}
          <span>
            {count === null
              ? 'Count unknown'
              : verifyCount
                ? `${count} recorded · verify count`
                : `${count} on hand`}
          </span>
        </div>
      </div>
    </>
  );
  return (
    <article className={isSearchTarget ? 'rcard is-search-target' : 'rcard'}>
      {vm.productUrl ? (
        <a
          className="rcard-link"
          href={vm.productUrl}
          target="_blank"
          rel="noopener noreferrer nofollow"
          title="View this product at the store (opens in a new tab)"
        >
          {head}
        </a>
      ) : (
        head
      )}
      <div className="rcard-body">
        {verifyCount ? (
          <Link className="rcard-compare" href={`/inventory/${vm.stock?.itemId ?? vm.itemId}`}>
            Verify count
          </Link>
        ) : null}
        {onOrder ? (
          <Link href="/buy?tab=receiving" className="rcard-compare">
            Review incoming
          </Link>
        ) : null}
        {/* Outside the product link above: opening "Why this date?" must not
            also navigate to the store. */}
        {vm.reorderBy ? (
          <div className={`rcard-orderby ${vm.reorderBy.orderToday ? 'is-today' : ''}`}>
            <b>{vm.reorderBy.headline}</b>{' '}
            <span>{vm.reorderBy.summary ?? vm.reorderBy.detail}</span>
            <details>
              <summary>{vm.reorderBy.when ? 'Why this date?' : 'Stock and plan evidence'}</summary>
              <ReorderByEvidenceList view={vm.reorderBy} />
            </details>
            {vm.reorderBy.nextAction?.kind === 'set_target' ? (
              <Link className="rcard-compare" href={`/inventory/${vm.itemId}`}>
                {canDecide ? 'Set a target' : 'View target'}
              </Link>
            ) : null}
          </div>
        ) : null}
        {vm.hasVendors ? (
          <>
            <div className="rcard-seller">
              <span>{vm.bestStore ?? 'Store'}</span>
              <span className="rcard-seller-actions">
                <button type="button" className="rcard-compare" onClick={onCompare}>
                  {vm.storeCount > 1 ? `Compare ${vm.storeCount} stores` : 'Store details'}
                </button>
                {onSearchOtherStores && canDecide ? (
                  <button type="button" className="rcard-compare" onClick={onSearchOtherStores}>
                    Search stores
                  </button>
                ) : null}
              </span>
            </div>
            <div className="rcard-pricerow">
              <div className="rcard-price">
                <b>${vm.packPrice.toFixed(2)}</b>
                <span>per {vm.packSize > 1 ? 'pack' : 'unit'}</span>
              </div>
              {vm.storeCount > 1 && vm.bestIsLowest ? (
                <span className="rcard-best-price">Lowest price found</span>
              ) : null}
            </div>
            <p className="rcard-pack-size">
              {vm.packSize > 1 ? `${vm.packSize} units in each pack` : 'Sold individually'}
            </p>
            {vm.bestNeedsVerification ? (
              <p className="rcard-pack-size">
                Buy this at the store. The seller has to be verified before ProcureMate can order
                from it.
                {onVerifySeller && canDecide ? (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="rcard-compare"
                      disabled={verifying}
                      onClick={() => {
                        setVerifying(true);
                        void onVerifySeller().finally(() => setVerifying(false));
                      }}
                    >
                      {verifying ? 'Verifying…' : 'Mark seller verified'}
                    </button>
                  </>
                ) : null}
              </p>
            ) : null}
            {integrated && !onOrder ? (
              <span className="rcard-buyhere">Buy in ProcureMate</span>
            ) : null}
            {onOrder || !canDecide ? null : cartQty > 0 ? (
              inCart
            ) : (
              <div className="rcard-purchase">
                <div className="rcard-quantity-row">
                  <label htmlFor={`quantity-${vm.itemId}`}>Quantity</label>
                  <div className="restock-qty">
                    <button
                      type="button"
                      aria-label={`Decrease packs of ${vm.displayName}`}
                      disabled={qty <= 1}
                      onClick={() => setSelectedQty(Math.max(1, qty - 1))}
                    >
                      −
                    </button>
                    <input
                      id={`quantity-${vm.itemId}`}
                      aria-label={`Quantity for ${vm.displayName}`}
                      type="number"
                      min="1"
                      max={MAX_PACKS_PER_LINE}
                      step="1"
                      value={qty}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (Number.isInteger(value) && value >= 1)
                          setSelectedQty(Math.min(MAX_PACKS_PER_LINE, value));
                      }}
                    />
                    <button
                      type="button"
                      aria-label={`Increase packs of ${vm.displayName}`}
                      disabled={atMax}
                      onClick={() => setSelectedQty(qty + 1)}
                    >
                      +
                    </button>
                  </div>
                </div>
                <p className="rcard-quantity-total">
                  {qty} {unit}
                  {vm.packSize > 1 ? ` × ${vm.packSize} = ${qty * vm.packSize} units total` : ''}
                </p>
                {atMax ? (
                  <p className="rcard-quantity-total" role="status">
                    One order holds up to {MAX_PACKS_PER_LINE}
                    {shortfall > MAX_PACKS_PER_LINE ? '. Order the rest once these arrive.' : '.'}
                  </p>
                ) : null}
                <button
                  type="button"
                  className="rcard-add"
                  onClick={() => onQuickAdd(qty)}
                  aria-label={`Add ${qty} ${unit} of ${vm.displayName} to order`}
                >
                  Add {qty} {unit} <span>${(qty * vm.packPrice).toFixed(2)}</span>
                </button>
              </div>
            )}
            {decision ? (
              <details className="rcard-argus-detail">
                <summary>
                  Argus recommendation{vm.savings ? ` · Save $${Math.round(vm.savings)}/yr` : ''}
                </summary>
                <RecDecisionBar
                  model={decision}
                  itemId={vm.itemId}
                  displayName={vm.displayName}
                  canDecide={canDecide}
                />
              </details>
            ) : null}
          </>
        ) : (
          <>
            <p className="rcard-novendor">
              Search the stores you can order from, or research prices across the web.
            </p>
            {onOrder ? null : canDecide && cartQty > 0 ? (
              // A store listing just added from Search other stores, before the
              // page has reloaded its price: the card still shows what's in the cart.
              inCart
            ) : canDecide ? (
              <div className="rcard-find-actions">
                {onSearchOtherStores ? (
                  <button type="button" className="rcard-find" onClick={onSearchOtherStores}>
                    Search stores
                  </button>
                ) : null}
                <FindStoreButton
                  itemId={vm.itemId}
                  onSearchOtherStores={onSearchOtherStores}
                  className={onSearchOtherStores ? 'rcard-compare' : 'rcard-find'}
                />
              </div>
            ) : (
              <Link href={`/inventory/${vm.itemId}`} className="rcard-compare">
                View item
              </Link>
            )}
          </>
        )}
      </div>
    </article>
  );
}
