'use client';
import { useEffect, useRef, useState } from 'react';
import type { StoreComparison } from '@/lib/buy/compare-stores-model';
import type { ShopCardVM } from '@/lib/buy/shop-card-vm';
import { packNoun, packsForUnits } from '@/lib/buy/pack';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { ProductImage } from './product-image';
import { safeHttpUrl } from '@/lib/buy/safe-url';
import { FindStoreButton } from './find-store-button';
import { PriceAnalysisPanel } from './price-analysis-panel';
import type { PriceAnalysisResponse } from '@/lib/pricing/price-analysis-load';

/** What the modal hands back to the cart when the user adds. */
interface AddToCart {
  key: string;
  name: string;
  category: string | null;
  vendorId: string;
  vendorName: string;
  /** What one pack costs at the chosen store — the amount qty multiplies. */
  packPrice: number;
  /** Units per pack at the chosen store. */
  packSize: number;
  /** Per-unit price, display only. */
  unitPrice: number;
  productUrl: string | null;
  /** The rail refuses this seller until it is verified: the cart buys it at the store. */
  buyAtStore: boolean;
}

export function CompareStoresModal({
  vm,
  initialQty,
  initialVendorId,
  canAdd = true,
  canSearchStores = true,
  onSearchOtherStores,
  onClose,
  onAdd,
}: {
  vm: ShopCardVM;
  initialQty: number;
  initialVendorId?: string;
  canAdd?: boolean;
  canSearchStores?: boolean;
  /** The store catalogue search for this item, offered when web research can't run. */
  onSearchOtherStores?: () => void;
  onClose: () => void;
  onAdd: (line: AddToCart, qty: number) => void;
}) {
  const previousFocus = useRef<HTMLElement | null>(null);
  const [comparison, setComparison] = useState<StoreComparison | null>(null);
  const [error, setError] = useState(false);
  const [selected, setSelected] = useState<string | null>(initialVendorId ?? null);
  const [quantity, setQty] = useState<number | null>(initialQty > 0 ? initialQty : null);
  const [retry, setRetry] = useState(0);
  const [analysis, setAnalysis] = useState<PriceAnalysisResponse | null>(null);
  const [requiredUnits, setRequiredUnits] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const refreshPrices = async () => {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      const query = requiredUnits ? `?requiredUnits=${encodeURIComponent(requiredUnits)}` : '';
      const response = await fetch(`/api/inventory/${vm.itemId}/price-analysis${query}`, {
        method: 'POST',
      });
      const result = (await response.json()) as { ok: boolean; data?: PriceAnalysisResponse };
      if (!response.ok || !result.ok || !result.data) throw new Error('Price check failed');
      setAnalysis(result.data);
      setComparison(result.data.comparison);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const query = requiredUnits ? `?requiredUnits=${encodeURIComponent(requiredUnits)}` : '';
        const res = await fetch(`/api/inventory/${vm.itemId}/price-analysis${query}`, {
          cache: 'no-store',
        });
        const json = (await res.json()) as { ok: boolean; data?: PriceAnalysisResponse };
        if (!active) return;
        if (res.ok && json.ok && json.data) {
          setComparison(json.data.comparison);
          setAnalysis(json.data);
          setError(false);
        } else setError(true);
      } catch {
        if (active) setError(true);
      }
    })();
    return () => {
      active = false;
    };
  }, [vm.itemId, retry, requiredUnits]);

  const rows = comparison?.rows ?? null;
  // A store that says the product is not available cannot be chosen. The
  // selection DEFAULTS to the best remaining store by derivation — no effect
  // materializing it into state, so it can never lag the rows by a render.
  const selectable = rows?.filter((r) => r.available !== false) ?? [];
  const chosen = selectable.find((r) => r.vendorId === selected) ?? selectable[0] ?? null;
  // qty is PACKS, so the total multiplies the pack price. Quoting
  // landedUnit * qty here is what showed "$0.62" for a $13.23 bottle.
  const qty = quantity ?? packsForUnits(vm.belowPar, chosen?.packSize ?? 1);
  const total = chosen ? chosen.packPrice * qty : 0;

  const add = () => {
    if (!chosen || !canAdd) return;
    onAdd(
      {
        key: vm.key,
        name: vm.displayName,
        category: vm.category,
        vendorId: chosen.vendorId,
        vendorName: chosen.vendorName,
        packPrice: chosen.packPrice,
        packSize: chosen.packSize,
        unitPrice: chosen.perUnit,
        productUrl: safeHttpUrl(chosen.productUrl),
        buyAtStore: chosen.needsVerification,
      },
      qty,
    );
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="restock-modal-panel"
        hideClose
        aria-describedby={undefined}
        onOpenAutoFocus={() => {
          previousFocus.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!document.querySelector('[role="dialog"]') && previousFocus.current?.isConnected) {
            previousFocus.current.focus();
          }
        }}
      >
        <header className="restock-modal-head">
          <span className="rcard-thumb rcard-thumb--modal" aria-hidden>
            <ProductImage
              name={vm.displayName}
              category={vm.category}
              productUrl={chosen ? safeHttpUrl(chosen.productUrl) : vm.productUrl}
              iconSize={20}
            />
          </span>
          <div className="restock-modal-headtext">
            <DialogTitle className="restock-modal-title">
              Compare stores for {vm.displayName}
            </DialogTitle>
            <div className="restock-modal-sub">
              {rows ? `${rows.length} stores` : 'Loading stores…'}
              {vm.par > 0 ? ` · ${vm.onHand} on hand · target level ${vm.par}` : ''}
            </div>
          </div>
          <button type="button" className="restock-modal-x" onClick={onClose} aria-label="Close">
            <XGlyph />
          </button>
        </header>

        <div className="restock-modal-body">
          <h3>Saved store estimates</h3>
          <p className="pm-muted">
            Cart prices use the saved store selection. The delivered evidence below does not
            authorize an order; checkout must revalidate the selected offer.
          </p>
          {error ? (
            <div className="restock-modal-empty" role="alert">
              <p>Couldn’t load store prices. Check your connection and try again.</p>
              <button
                type="button"
                className="pm-btn is-sm"
                onClick={() => {
                  setError(false);
                  setRetry((n) => n + 1);
                }}
              >
                Try again
              </button>
            </div>
          ) : !rows ? (
            <div className="restock-modal-empty">Loading vendor offers…</div>
          ) : rows.length === 0 ? (
            // Never a dead end: with no offers the modal has no footer and thus
            // no action, so give the user the thing that actually creates one.
            <div className="restock-modal-empty">
              <p style={{ marginBottom: 10 }}>No seller linked yet.</p>
              {canSearchStores ? (
                <FindStoreButton itemId={vm.itemId} onSearchOtherStores={onSearchOtherStores} />
              ) : (
                <p>An owner or manager can find a store.</p>
              )}
            </div>
          ) : (
            <ul className="restock-store-list">
              {rows.map((r) => {
                const isSel = chosen?.vendorId === r.vendorId;
                const href = safeHttpUrl(r.productUrl);
                return (
                  <li key={r.vendorId}>
                    <button
                      type="button"
                      className={`restock-store-row ${isSel ? 'is-selected' : ''}`}
                      onClick={() => {
                        setSelected(r.vendorId);
                        setQty(null);
                      }}
                      disabled={r.available === false}
                      aria-pressed={isSel}
                    >
                      <span className="rcard-thumb restock-store-photo" aria-hidden>
                        <ProductImage
                          name={vm.displayName}
                          category={vm.category}
                          productUrl={href}
                        />
                      </span>
                      <span className="restock-store-main">
                        <span className="restock-store-nameline">
                          <span className="restock-store-name" data-testid="store-name">
                            {r.vendorName}
                          </span>
                          {r.isBest ? (
                            <span className="pm-pill is-pos">Best total price</span>
                          ) : null}
                          {r.tooLate ? (
                            <span
                              className="pm-pill is-warn"
                              title="Arrives after you are expected to run out"
                            >
                              Too late
                            </span>
                          ) : null}
                          {r.available === false ? (
                            <span className="pm-pill">Not available now</span>
                          ) : null}
                        </span>
                        {/* Worded by the comparison, so web and phone match:
                            Zinc's delivery and arrival, or a stored quote's date. */}
                        {r.meta ? (
                          <span className="restock-store-meta" data-testid="store-meta">
                            {r.meta}
                          </span>
                        ) : null}
                      </span>
                      <span className="restock-store-price">
                        ${r.packPrice.toFixed(2)}
                        <span className="restock-store-ea">
                          {r.packSize > 1 ? `pack of ${r.packSize}` : 'each'}
                        </span>
                      </span>
                      <span className={`restock-radio ${isSel ? 'is-on' : ''}`} aria-hidden>
                        {isSel ? <span className="restock-radio-dot" /> : null}
                      </span>
                    </button>
                    {href ? (
                      <a
                        className="restock-store-link"
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {r.orderable ? `View ${r.vendorName} product` : `Buy at ${r.vendorName}`}
                      </a>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
          {comparison?.notes.map((note) => (
            <p key={note} className="restock-modal-empty">
              {note}
            </p>
          ))}
          {analysis ? (
            <PriceAnalysisPanel
              value={analysis}
              busy={busy}
              onQuantity={setRequiredUnits}
              onRefresh={() => {
                void refreshPrices();
              }}
            />
          ) : null}
        </div>

        {rows?.length === 1 && canSearchStores ? (
          <div className="restock-modal-research">
            <FindStoreButton
              itemId={vm.itemId}
              label="Find more stores"
              className="pm-btn is-sm"
              onSearchOtherStores={onSearchOtherStores}
            />
          </div>
        ) : null}
        {!canAdd ? (
          <p className="restock-modal-empty">
            This item is already on the way, or purchasing is managed by your team.
          </p>
        ) : null}
        {chosen && canAdd ? (
          <div className="restock-modal-foot">
            <div className="restock-qty">
              <button
                type="button"
                onClick={() => setQty(Math.max(1, qty - 1))}
                aria-label="Decrease quantity"
              >
                −
              </button>
              <span aria-label="Packs">{qty}</span>
              <button type="button" onClick={() => setQty(qty + 1)} aria-label="Increase quantity">
                +
              </button>
            </div>
            <div className="restock-modal-total">
              <span className="restock-modal-total-label">
                {qty} × {chosen.packSize} = {qty * chosen.packSize}{' '}
                {qty * chosen.packSize === 1 ? 'unit' : 'units'} · before tax
              </span>
              <span className="restock-modal-total-value">${total.toFixed(2)}</span>
            </div>
            <button type="button" className="restock-add-btn" onClick={add}>
              <CartGlyph />
              Add to cart · {qty} {packNoun(qty, chosen.packSize)}
            </button>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function XGlyph() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden
    >
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}
function CartGlyph() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <circle cx="9" cy="20" r="1.4" />
      <circle cx="18" cy="20" r="1.4" />
      <path d="M2 3h3l2.4 12.4a2 2 0 0 0 2 1.6h8.2a2 2 0 0 0 2-1.6L22 7H6" />
    </svg>
  );
}
