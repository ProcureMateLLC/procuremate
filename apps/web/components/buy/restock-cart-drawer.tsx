'use client';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { CartApi } from './restock-cart';
import {
  buildCheckoutModel,
  MAX_PACKS_PER_LINE,
  type RetailerGroup,
} from '@/lib/buy/checkout-model';
import { buyLinkFor } from '@/lib/buy/issue-links';
import { packNoun } from '@/lib/buy/pack';
import { retailerLabel, type RetailerKey } from '@/lib/ordering/retailer';
import { computeMaxPriceCents, toCents } from '@procuremate/shared-types';
import { ProductImage } from './product-image';
import { verifiableVendorIds, verifySellers } from './verify-sellers';
import { useToast } from '@/components/ui/toast';
import { ShipToForm, type ShipToDraftValues } from '@/components/locations/ship-to-form';

export interface ShipToChoice {
  locationId: string;
  name: string;
  complete: boolean;
  /** One-line address preview when complete. */
  preview: string | null;
  /** Current (possibly partial) fields, so the user can fix an address inline. */
  draft: ShipToDraftValues;
}

interface PlacedOrder {
  /** Always a RetailerKey — it comes from the group we just ordered. Typing it
   *  as such keeps retailerLabel's exhaustive map honest instead of casting. */
  retailer: RetailerKey;
  providerOrderId: string;
  units: number;
}

// Only the DETERMINISTIC pre-placement rejections can honestly promise "nothing
// was charged" — they fail before we ever call the store. A provider_error or a
// network drop may mean the order WAS placed (a lost response), so those must
// never claim it wasn't; they send the user to Orders to check instead.
const ORDER_ERROR_COPY: Record<string, string> = {
  not_configured: 'Ordering isn’t available right now. Nothing was sent.',
  not_connected: 'Connect this store in Settings → Purchasing before ordering.',
  incomplete_ship_to: 'This building needs a full delivery address first.',
  vendor_unverified: 'This seller needs to be verified before you can order from it.',
  price_changed: 'Prices changed since you added these — review the cart and try again.',
  mixed_retailers: 'These items are from different stores — placing them one store at a time.',
  unsupported_retailer: 'We can’t order from that store yet.',
  provider_error:
    'We couldn’t confirm this order with the store. Check the Orders tab before trying again — it may already be placed.',
};

const UNCONFIRMED_COPY =
  'We couldn’t confirm this order. Check the Orders tab before trying again — it may already be placed.';

type Step = 'cart' | 'done';

export function RestockCartDrawer({
  cart,
  shipToOptions,
  connectedRetailers,
  testMode,
  orderingEnabled = true,
  canPurchase = true,
  onReturnFocus,
  onClose,
  imageForItem,
}: {
  cart: CartApi;
  shipToOptions: ShipToChoice[];
  connectedRetailers: string[];
  testMode: boolean;
  orderingEnabled?: boolean;
  canPurchase?: boolean;
  onReturnFocus?: () => void;
  onClose: () => void;
  /**
   * The item card's saved retailer photo (PM-520), for lines that carry none:
   * carts saved before lines kept a photo, and adds from Compare stores.
   */
  imageForItem?: (itemId: string) => string | null;
}) {
  const router = useRouter();
  const toast = useToast();
  const [step, setStep] = useState<Step>('cart');
  const [placing, setPlacing] = useState<string | null>(null);
  const [placed, setPlaced] = useState<PlacedOrder[]>([]);

  // Prefer a building that already has a full address; otherwise start on the
  // first building so the user can fill one in inline.
  const firstComplete = shipToOptions.find((o) => o.complete);
  const [locationId, setLocationId] = useState<string>(
    firstComplete?.locationId ?? shipToOptions[0]?.locationId ?? '',
  );

  const connectedSet = useMemo(() => new Set(connectedRetailers), [connectedRetailers]);
  const model = useMemo(
    () => buildCheckoutModel(cart.lines, connectedSet),
    [cart.lines, connectedSet],
  );

  const money = (n: number) => `$${n.toFixed(2)}`;
  const canOrderAnything = orderingEnabled && model.orderable.length > 0;
  const externalLines = orderingEnabled ? model.external : cart.lines;
  const selectedOption = shipToOptions.find((o) => o.locationId === locationId) ?? null;
  const selectedShipTo = selectedOption?.complete ? selectedOption : null;

  // Sellers verified from this cart. If the rail refuses again after they were
  // verified, the refused seller is not one on these lines (the store's own row,
  // picked at checkout), so the toast sends the person to Vendors instead of
  // offering the same tap in a loop.
  const verifiedHere = useRef(new Set<string>());

  /**
   * The rail refused a seller flagged "verify before ordering" (nothing was
   * sent). The refusal can't name it (installed phones parse the error envelope
   * strictly), so the one tap verifies every seller on this store's lines: the
   * ones the person just tried to buy from. Then they place it again.
   */
  const offerVerifySellers = (group: RetailerGroup) => {
    const vendorIds = verifiableVendorIds(group.lines.map((l) => l.vendorId)).filter(
      (id) => !verifiedHere.current.has(id),
    );
    if (vendorIds.length === 0) {
      toast.show({
        variant: 'error',
        title: ORDER_ERROR_COPY.vendor_unverified!,
        action: { label: 'Open vendors', onClick: () => router.push('/settings?tab=vendors') },
      });
      return;
    }
    toast.show({
      variant: 'error',
      title: ORDER_ERROR_COPY.vendor_unverified!,
      action: {
        label: vendorIds.length === 1 ? 'Mark seller verified' : 'Mark sellers verified',
        onClick: () => void verify(vendorIds, 'Seller verified. Place the order again.'),
      },
    });
  };

  const verify = async (vendorIds: string[], done: string): Promise<boolean> => {
    const result = await verifySellers(vendorIds);
    if (!result.ok) {
      toast.error(result.message);
      return false;
    }
    for (const id of vendorIds) verifiedHere.current.add(id);
    toast.success(done);
    router.refresh();
    return true;
  };

  /** A line waiting to be bought at the store because its seller must be verified. */
  const verifyLine = async (line: CartApi['lines'][number]) => {
    const ok = await verify([line.vendorId], 'Seller verified. You can order it here now.');
    if (!ok) return;
    const { qty, ...rest } = line;
    cart.add({ ...rest, buyAtStore: false }, qty);
  };

  const placeGroup = async (group: RetailerGroup) => {
    if (!orderingEnabled || !canPurchase || !selectedShipTo || placing !== null) return;
    setPlacing(group.retailer);
    try {
      const res = await fetch('/api/ordering/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          locationId: selectedShipTo.locationId,
          // Summed per line in integer cents, exactly as the server recomputes
          // it: the float subtotal rounded once lands a cent off on sub-cent
          // pack prices, and the server refuses any mismatch as price_changed.
          approvedTotalCents: computeMaxPriceCents(
            group.lines.map((l) => ({ unitPriceCents: toCents(l.packPrice), quantity: l.qty })),
            0,
          ),
          lines: group.lines.map((l) => ({
            recommendationId: l.recId,
            inventoryItemId: l.itemId,
            productUrl: l.productUrl,
            quantity: l.qty,
            packSize: l.packSize,
            vendorId: l.vendorId || undefined,
            // The provider orders one product-page listing per unit of
            // `quantity`, and that listing IS the pack — so the price sent
            // must be the pack price, not the per-unit price.
            unitPriceDollars: l.packPrice,
          })),
        }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { providerOrderId: string; status?: string; alreadyPlaced?: boolean };
        error?: { code?: string; message?: string };
      };

      if (!res.ok || !json.ok) {
        const code = json.error?.code ?? '';
        if (code === 'vendor_unverified') {
          offerVerifySellers(group);
          return;
        }
        toast.error(ORDER_ERROR_COPY[code] ?? json.error?.message ?? 'Couldn’t place the order.');
        return;
      }
      // A recovered replay or an immediate store failure bought nothing. Keep
      // the cart so the person can retry after reviewing the store's reason.
      if (
        json.data?.status &&
        ['failed', 'cancelled', 'order_failed', 'cancelled_by_retailer'].includes(json.data.status)
      ) {
        toast.error(
          `${retailerLabel(group.retailer)} didn’t complete this order, so nothing was bought. See why under Orders, then try again with the same items.`,
        );
        return;
      }

      const units = group.lines.reduce((s, l) => s + l.qty, 0);
      setPlaced((prev) => [
        ...prev,
        { retailer: group.retailer, providerOrderId: json.data!.providerOrderId, units },
      ]);
      // Remove the just-ordered lines from the cart.
      for (const l of group.lines) cart.remove(l.key);
      router.refresh();
      setStep('done');
    } catch {
      toast.error(UNCONFIRMED_COPY);
    } finally {
      setPlacing(null);
    }
  };

  const title = step === 'cart' ? 'Your order' : 'Order placed';

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && placing === null) onClose();
      }}
    >
      <DialogContent
        className="restock-drawer"
        hideClose
        aria-describedby={undefined}
        onCloseAutoFocus={(event) => {
          if (onReturnFocus) {
            event.preventDefault();
            onReturnFocus();
          }
        }}
        onEscapeKeyDown={(event) => {
          if (placing !== null) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (placing !== null) event.preventDefault();
        }}
      >
        <header className="restock-drawer-head">
          <DialogTitle className="restock-drawer-title">{title}</DialogTitle>
          <button
            type="button"
            className="restock-modal-x"
            onClick={onClose}
            disabled={placing !== null}
            aria-label="Close"
          >
            <XGlyph />
          </button>
        </header>

        {testMode ? (
          <div className="pm-pill is-warn restock-testmode-banner">
            Test mode — orders are placed in the store’s sandbox, not for real.
          </div>
        ) : null}

        {step === 'cart' &&
          (cart.count === 0 ? (
            <EmptyCart onClose={onClose} />
          ) : (
            <>
              <div className="restock-drawer-body">
                {cart.lines.map((l) => (
                  <div key={l.key} className="restock-cart-line">
                    <span className="rcard-thumb rcard-thumb--sm" aria-hidden>
                      <ProductImage
                        name={l.name}
                        category={l.category}
                        productUrl={l.productUrl}
                        imageUrl={l.imageUrl ?? imageForItem?.(l.itemId) ?? null}
                        iconSize={18}
                      />
                    </span>
                    <div className="restock-cart-line-main">
                      <div className="restock-cart-line-top">
                        <span className="restock-cart-line-name">{l.name}</span>
                        <span className="restock-cart-line-total">
                          {money(l.qty * l.packPrice)}
                        </span>
                      </div>
                      <div className="restock-cart-line-vendor">
                        {l.vendorName} · {money(l.packPrice)} per{' '}
                        {l.packSize > 1 ? `pack of ${l.packSize}` : 'unit'}
                      </div>
                      <div className="restock-cart-quantity-summary">
                        {l.qty} {packNoun(l.qty, l.packSize)}
                        {l.packSize > 1
                          ? ` × ${l.packSize} = ${l.qty * l.packSize} units total`
                          : ''}
                      </div>
                      <div className="restock-cart-line-controls">
                        <div className="restock-qty restock-qty--sm">
                          <button
                            type="button"
                            disabled={placing !== null}
                            onClick={() => cart.setQty(l.key, l.qty - 1)}
                            aria-label={`Decrease ${l.name}`}
                          >
                            −
                          </button>
                          <span>{l.qty}</span>
                          <button
                            type="button"
                            disabled={placing !== null || l.qty >= MAX_PACKS_PER_LINE}
                            onClick={() => cart.setQty(l.key, l.qty + 1)}
                            aria-label={`Increase ${l.name}`}
                          >
                            +
                          </button>
                        </div>
                        <button
                          type="button"
                          className="restock-cart-remove"
                          disabled={placing !== null}
                          onClick={() => cart.remove(l.key)}
                        >
                          Remove
                        </button>
                      </div>
                      {l.qty >= MAX_PACKS_PER_LINE ? (
                        <div className="restock-drawer-hint" role="status">
                          One order holds up to {MAX_PACKS_PER_LINE} of an item.
                        </div>
                      ) : null}
                    </div>
                  </div>
                ))}
                <div className="restock-checkout-details">
                  {canOrderAnything && canPurchase ? (
                    <>
                      <div className="restock-drawer-label">Deliver to</div>
                      {shipToOptions.length === 0 ? (
                        <div className="restock-modal-empty">
                          Add a building first in{' '}
                          <Link href="/locations" className="restock-inline-link">
                            Locations
                          </Link>
                          , then come back to order.
                        </div>
                      ) : (
                        <>
                          <select
                            disabled={placing !== null}
                            className="restock-shipto-select"
                            value={locationId}
                            onChange={(e) => setLocationId(e.target.value)}
                            aria-label="Delivery building"
                          >
                            {shipToOptions.map((o) => (
                              <option key={o.locationId} value={o.locationId}>
                                {o.name}
                                {o.complete && o.preview
                                  ? ` — ${o.preview}`
                                  : ' — needs an address'}
                              </option>
                            ))}
                          </select>
                          {/* No dead-end: an incomplete building gets the address form
                      right here, so the user never leaves checkout to fix it. */}
                          {selectedOption && !selectedOption.complete ? (
                            <div className="restock-shipto-editor">
                              <div className="restock-drawer-hint">
                                Add a delivery address for {selectedOption.name} to ship here.
                              </div>
                              <ShipToForm
                                buildingId={selectedOption.locationId}
                                buildingName={selectedOption.name}
                                initial={selectedOption.draft}
                              />
                            </div>
                          ) : null}
                        </>
                      )}

                      <div className="restock-drawer-label">Payment</div>
                      <div className="restock-detail-row">
                        <span className="rcard-thumb rcard-thumb--sm" aria-hidden>
                          <CardGlyph />
                        </span>
                        <div className="restock-detail-main">
                          <div className="restock-detail-title">Your connected store account</div>
                          <div className="restock-detail-sub">
                            Uses the payment method on your connected store account.
                          </div>
                        </div>
                      </div>
                    </>
                  ) : null}

                  {orderingEnabled &&
                    model.needsConnection.map((group) => (
                      <div key={group.retailer} className="restock-connect-note">
                        <div className="restock-drawer-label">
                          {retailerLabel(group.retailer)} · {group.lines.length} items
                        </div>
                        <div className="restock-modal-empty">
                          Connect your {retailerLabel(group.retailer)} account to order these.{' '}
                          <Link href="/settings/purchasing" className="restock-inline-link">
                            Connect a store
                          </Link>
                        </div>
                      </div>
                    ))}

                  {externalLines.length > 0 ? (
                    <div className="restock-connect-note">
                      <div className="restock-drawer-label">
                        Buy at the store · {externalLines.length}
                      </div>
                      <div className="restock-order-list">
                        {externalLines.map((l) => (
                          <div key={l.key} className="restock-order-item">
                            <div>
                              <span>
                                {l.qty} × {l.name}
                              </span>
                              {!l.productUrl ? (
                                <div className="restock-detail-sub">
                                  <span>at {l.vendorName}</span>
                                  <div>No product link is saved for this quote.</div>
                                </div>
                              ) : null}
                              {l.buyAtStore &&
                              canPurchase &&
                              orderingEnabled &&
                              verifiableVendorIds([l.vendorId]).length > 0 ? (
                                <div className="restock-detail-sub">
                                  <span>
                                    {l.vendorName} has to be verified before ordering here.
                                  </span>{' '}
                                  <button
                                    type="button"
                                    className="restock-cart-remove"
                                    disabled={placing !== null}
                                    onClick={() => void verifyLine(l)}
                                  >
                                    Mark seller verified
                                  </button>
                                </div>
                              ) : null}
                            </div>
                            {l.productUrl ? (
                              <a
                                href={l.productUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="restock-inline-link"
                              >
                                View at store ↗
                              </a>
                            ) : canPurchase ? (
                              <Link
                                href={buyLinkFor({ productName: l.name })}
                                onClick={(event) => {
                                  if (placing !== null) {
                                    event.preventDefault();
                                    return;
                                  }
                                  onClose();
                                }}
                                aria-label={`Search stores for ${l.name}`}
                                aria-disabled={placing !== null}
                                tabIndex={placing !== null ? -1 : undefined}
                                className={
                                  placing !== null ? 'restock-muted' : 'restock-inline-link'
                                }
                              >
                                Search stores
                              </Link>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="restock-drawer-foot">
                <div className="restock-drawer-row">
                  <span>Estimated total</span>
                  <strong className="restock-drawer-row-strong">{money(cart.total)}</strong>
                </div>
                {!canPurchase ? (
                  <p className="restock-drawer-hint">An owner or manager places purchases.</p>
                ) : !orderingEnabled ? (
                  <div className="restock-modal-empty">
                    Ordering isn’t set up yet. Your cart is saved.
                  </div>
                ) : !canOrderAnything ? (
                  <div className="restock-modal-empty">
                    {model.needsConnection.length > 0
                      ? 'Connect the stores listed above to order here. Your cart is saved.'
                      : 'These items are bought directly from the store. Your cart is saved.'}
                  </div>
                ) : (
                  model.orderable.map((group) => {
                    const disabled = !selectedShipTo || placing !== null;
                    return (
                      <button
                        key={group.retailer}
                        type="button"
                        className="restock-add-btn is-aqua restock-drawer-cta"
                        disabled={disabled}
                        onClick={() => void placeGroup(group)}
                      >
                        {placing === group.retailer
                          ? 'Placing…'
                          : `Place ${retailerLabel(group.retailer)} order · ${money(group.subtotal)}`}
                      </button>
                    );
                  })
                )}
                {canOrderAnything && canPurchase ? (
                  <p className="restock-drawer-hint">
                    The final total may be up to 5% higher for tax, delivery, or price changes.
                  </p>
                ) : null}
                {!selectedShipTo && canOrderAnything && canPurchase ? (
                  <div className="restock-drawer-hint">
                    {selectedOption && !selectedOption.complete
                      ? 'Add the delivery address above to place this order.'
                      : 'Pick a delivery building to place an order.'}
                  </div>
                ) : null}
              </div>
            </>
          ))}

        {step === 'done' && (
          <div className="restock-drawer-done">
            <div className="restock-drawer-done-check">
              <CheckGlyph />
            </div>
            <div className="restock-drawer-done-title">{title}</div>
            <div className="restock-drawer-done-sub">
              We sent the order to the store. It’ll appear under Orders, and your counts update when
              someone checks it in at Receiving.
            </div>
            <div className="restock-done-card">
              {placed.map((p) => (
                <div key={p.providerOrderId} className="restock-drawer-row">
                  <span>
                    {retailerLabel(p.retailer)} · {p.units} packs
                  </span>
                  <span className="restock-drawer-row-strong">{p.providerOrderId}</span>
                </div>
              ))}
            </div>
            {cart.count > 0 ? (
              <button type="button" className="restock-btn-ghost" onClick={() => setStep('cart')}>
                Back to remaining items
              </button>
            ) : null}
            <Link
              href="/buy?tab=orders"
              className="restock-add-btn restock-drawer-cta"
              onClick={onClose}
            >
              View orders
            </Link>
            <button type="button" className="restock-btn-ghost" onClick={onClose}>
              Keep shopping
            </button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function EmptyCart({ onClose }: { onClose: () => void }) {
  return (
    <div className="restock-drawer-empty">
      <div className="restock-drawer-empty-icon">
        <CartGlyph size={26} />
      </div>
      <div className="restock-drawer-empty-title">Your cart is empty</div>
      <div className="restock-drawer-empty-sub">
        Add the supplies you need. Quantities and delivery stay together here.
      </div>
      <button type="button" className="restock-add-btn is-aqua" onClick={onClose}>
        Browse items
      </button>
    </div>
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
function CartGlyph({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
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
function CheckGlyph() {
  return (
    <svg
      width="34"
      height="34"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M20 6L9 17l-5-5" />
    </svg>
  );
}
function CardGlyph() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="2" y="5" width="20" height="14" rx="2" />
      <path d="M2 10h20" />
    </svg>
  );
}
