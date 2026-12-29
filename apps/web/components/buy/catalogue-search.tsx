'use client';
import { ProductImage } from './product-image';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CatalogueOffer } from '@/lib/buy/catalogue-search';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';

/**
 * The counting units offered first. The unit only has to stay the same for an
 * item (picks, orders, deliveries and camera readings are checked against it),
 * so a short list keeps one product from being spelled three ways; "Other…"
 * still takes anything else.
 */
const COMMON_UNITS = ['each', 'roll', 'bottle', 'box', 'bag', 'can', 'pair'] as const;
const OTHER_UNIT = '__other';

/** "12 rolls", "1 box", "12 each": words for a count of a unit. */
function countOf(count: number, unit: string): string {
  if (count === 1 || unit === 'each' || /s$/i.test(unit)) return `${count} ${unit}`;
  return `${count} ${unit}${/(x|ch|sh)$/i.test(unit) ? 'es' : 's'}`;
}

interface ApiResult<T> {
  ok: boolean;
  data?: T;
  error?: { message?: string };
}

/** The tracked item a search buys for: the card whose own button started it. */
export interface CatalogueTarget {
  itemId: string;
  displayName: string;
  unit?: string | null;
}

/** What one "Add to cart" hands back: the item, the listing, and its seller. */
export interface CatalogueAdded {
  inventoryItemId: string;
  displayName: string;
  offer: CatalogueOffer;
  /** The store's vendor row the listing was saved under; '' when saving failed. */
  vendorId: string;
  vendorName: string;
}

/**
 * "Search other stores" (PM-408, gap 1): the stores ProcureMate can order from.
 *
 * Typing filters your own stock instantly and for free. Reaching the retailers
 * is a metered Zinc catalogue call per store, so it is behind a deliberate
 * button rather than a keystroke — one press, one search. Each row is the
 * retailer's own listing: its title, its photo and its price.
 *
 * Every selection confirms its counting units. A target is only a suggestion
 * until the operator confirms the exact variant. The ordinary inventory API
 * atomically retains the private listing identity and reuses/creates stock at
 * quantity zero. Confirmed identity follows the existing order/receipt rail.
 */
export function CatalogueSearch({
  query,
  target = null,
  autoStart = false,
  onAdded,
  onBuyingForChange,
  hasMatches = false,
}: {
  query: string;
  target?: CatalogueTarget | null;
  /** Search on open: the person already asked for it (from a card's refusal). */
  autoStart?: boolean;
  /** Retained caller compatibility; all selections now require confirmed units. */
  requireKnownPack?: boolean;
  onAdded: (added: CatalogueAdded) => void;
  /** Which tracked item the results attach to, so its card can be marked. */
  onBuyingForChange?: (itemId: string | null) => void;
  /** The search box matched some of your items: the offer reads as "not what you need?". */
  hasMatches?: boolean;
}) {
  const [state, setState] = useState<'idle' | 'searching' | 'done' | 'error'>('idle');
  const [offers, setOffers] = useState<CatalogueOffer[]>([]);
  const [coverage, setCoverage] = useState({ partial: false, searchedRetailers: 0 });
  const [message, setMessage] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [selected, setSelected] = useState<CatalogueOffer | null>(null);
  const [pack, setPack] = useState('');
  const [unit, setUnit] = useState('each');
  const [confirmed, setConfirmed] = useState(false);
  const [otherUnit, setOtherUnit] = useState(false);
  // "Not this item": the person is buying something new after all.
  const [asNew, setAsNew] = useState(false);
  // The item the results were searched for, fixed when the search ran: an item
  // added from these results must not turn the rest into its prices.
  const [searchedFor, setSearchedFor] = useState<CatalogueTarget | null>(target);
  const buyingFor = asNew ? null : state === 'idle' ? target : searchedFor;
  const buyingForId = buyingFor?.itemId ?? null;
  useEffect(() => {
    onBuyingForChange?.(buyingForId);
  }, [buyingForId, onBuyingForChange]);
  useEffect(() => () => onBuyingForChange?.(null), [onBuyingForChange]);

  // An item already tracked keeps its counting unit; changing it here would only be refused.
  const lockedUnit = buyingFor?.unit?.trim() ? buyingFor.unit.trim() : null;
  const showOtherUnit = otherUnit || !(COMMON_UNITS as readonly string[]).includes(unit);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchInFlight = useRef(false);

  const search = useCallback(async () => {
    if (searchInFlight.current) return;
    searchInFlight.current = true;
    setSearchedFor(target);
    setState('searching');
    setMessage(null);
    try {
      const res = await fetch('/api/buy/product-search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ q: query }),
      });
      const body = (await res.json().catch(() => null)) as ApiResult<{
        offers: CatalogueOffer[];
        searchedRetailers: number;
      }> | null;
      if (!res.ok || !body?.ok || !body.data) {
        setMessage(body?.error?.message ?? 'Could not search the stores just now.');
        setState('error');
        return;
      }
      setOffers(body.data.offers);
      setCoverage({
        partial: res.headers.get('X-ProcureMate-Search-Status') === 'partial',
        searchedRetailers: body.data.searchedRetailers,
      });
      setState('done');
    } catch {
      setMessage('Could not reach ProcureMate to search.');
      setState('error');
    } finally {
      searchInFlight.current = false;
    }
  }, [query, target]);

  // Results render below the fold: bring them into view once they land, so a
  // finished search never looks like nothing happened.
  useEffect(() => {
    if (state !== 'done' && state !== 'error') return;
    rootRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, [state]);

  // One metered search per open, even when React runs the effect twice.
  const started = useRef(false);
  useEffect(() => {
    if (!autoStart || started.current) return;
    started.current = true;
    rootRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    queueMicrotask(() => void search());
  }, [autoStart, search]);

  const add = async (offer: CatalogueOffer) => {
    const packSize = Number(pack);
    if (
      !Number.isInteger(packSize) ||
      packSize < 1 ||
      packSize > 10000 ||
      !unit.trim() ||
      (buyingFor && !confirmed)
    )
      return;
    setAdding(offer.productUrl);
    setMessage(null);
    try {
      const res = await fetch('/api/inventory', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          selectedProduct: {
            title: offer.title,
            brand: offer.brand,
            productUrl: offer.productUrl,
            packPrice: offer.packPrice,
            packSize,
            shipping: offer.shipping,
            unit: unit.trim(),
            targetItemId: buyingFor?.itemId ?? null,
            confirmExisting: confirmed,
            imageUrl: offer.imageUrl,
          },
        }),
      });
      const body = (await res.json().catch(() => null)) as ApiResult<{
        id: string;
        display_name: string;
        vendorId: string;
        vendorName: string;
      }> | null;
      if (!res.ok || !body?.ok || !body.data?.id) {
        setMessage(
          body?.error?.message ??
            'Could not save that product. You can still view it at the store.',
        );
        return;
      }
      onAdded({
        inventoryItemId: body.data.id,
        displayName: body.data.display_name,
        offer: { ...offer, packSize, unitPrice: offer.packPrice / packSize },
        vendorId: body.data.vendorId,
        vendorName: body.data.vendorName,
      });
      setSelected(null);
    } catch {
      setMessage('Could not reach ProcureMate to add that.');
    } finally {
      setAdding(null);
    }
  };

  if (state === 'idle') {
    return (
      <div className="restock-catalogue" ref={rootRef}>
        <span>
          {buyingFor
            ? `Other stores for ${buyingFor.displayName}?`
            : hasMatches
              ? 'Not what you need?'
              : `Nothing here for “${query}”.`}
        </span>
        <button type="button" className="pm-btn is-sm" onClick={() => void search()}>
          {buyingFor ? 'Search stores' : `Search stores for “${query}”`}
        </button>
      </div>
    );
  }

  if (state === 'searching') {
    return (
      <div className="restock-catalogue" aria-live="polite" ref={rootRef}>
        <span>Checking the stores you can order from…</span>
      </div>
    );
  }

  if (state === 'error') {
    return (
      <div className="restock-catalogue" aria-live="polite" ref={rootRef}>
        <span>{message}</span>
        <button type="button" className="pm-btn is-sm" onClick={() => void search()}>
          Try again
        </button>
      </div>
    );
  }

  const partialNotice = coverage.partial ? (
    <div className="restock-catalogue">
      <span>
        Some stores couldn&apos;t be searched. Results from {coverage.searchedRetailers}{' '}
        {coverage.searchedRetailers === 1 ? 'store' : 'stores'}.
      </span>
      <button type="button" className="pm-btn is-sm" onClick={() => void search()}>
        Try again
      </button>
    </div>
  ) : null;

  if (offers.length === 0) {
    return (
      <div className="restock-catalogue-results" aria-live="polite" ref={rootRef}>
        {partialNotice}
        <div className="restock-catalogue">
          <span>
            {coverage.partial
              ? `No buyable matches in the available results for “${query}”.`
              : `No buyable match for “${query}” at the stores we searched. Try a different wording.`}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="restock-catalogue-results" aria-live="polite" ref={rootRef}>
      {partialNotice}
      <div className="restock-catalogue-head">
        {buyingFor ? (
          <>
            <strong>Prices for {buyingFor.displayName}</strong>
            <span>Confirm the exact variant and counting unit before adding a listing.</span>
            <div className="restock-catalogue-asnew">
              <span>Buying something else?</span>
              <button type="button" className="pm-btn is-sm" onClick={() => setAsNew(true)}>
                Track as a new item
              </button>
            </div>
          </>
        ) : (
          <>
            <strong>From other stores</strong>
            <span>You don&apos;t track these yet — buying one starts tracking it.</span>
          </>
        )}
      </div>
      {offers.map((offer) => (
        <div key={offer.productUrl} className="restock-catalogue-row">
          <span className="rcard-thumb restock-store-photo">
            <ProductImage
              name={offer.title}
              category={null}
              productUrl={offer.productUrl}
              imageUrl={offer.imageUrl}
            />
          </span>
          <div className="restock-catalogue-copy">
            <strong>
              {offer.title}
              {buyingFor ? null : <span className="pm-pill is-aqua">Not stocked</span>}
            </strong>
            <span>
              {offer.brand ? `${offer.brand} · ` : ''}
              {offer.retailerLabel}
              {offer.packSize && offer.packSize > 1 ? ` · pack of ${offer.packSize}` : ''}
            </span>
          </div>
          <div className="restock-catalogue-price">
            ${offer.packPrice.toFixed(2)}{' '}
            {!offer.packSize
              ? 'per purchase · pack size unknown'
              : offer.packSize && offer.packSize > 1
                ? 'per pack'
                : 'each'}
          </div>
          <a
            className="restock-again-link"
            href={offer.productUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            View
          </a>
          <button
            type="button"
            className="pm-btn is-sm is-primary"
            disabled={adding !== null}
            onClick={() => {
              setSelected(offer);
              setPack(offer.packSize?.toString() ?? '');
              setUnit(buyingFor?.unit ?? 'each');
              setConfirmed(false);
              setOtherUnit(false);
              setMessage(null);
            }}
          >
            {offer.packSize ? 'Add to cart' : 'Verify pack size before adding'}
          </button>
        </div>
      ))}
      <Dialog
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open && !adding) setSelected(null);
        }}
      >
        <DialogContent className="restock-confirm" aria-describedby="selected-listing-description">
          <DialogTitle>Confirm product and counting units</DialogTitle>
          {selected ? (
            <div className="restock-confirm-product">
              <span className="rcard-thumb restock-store-photo">
                <ProductImage
                  name={selected.title}
                  category={null}
                  productUrl={selected.productUrl}
                  imageUrl={selected.imageUrl}
                />
              </span>
              <div className="restock-confirm-copy">
                <strong>{selected.title}</strong>
                <span>
                  {selected.brand ? `${selected.brand} · ` : ''}
                  {selected.retailerLabel} · ${selected.packPrice.toFixed(2)} per purchase
                </span>
                <a href={selected.productUrl} target="_blank" rel="noopener noreferrer">
                  View at the store
                </a>
              </div>
            </div>
          ) : null}
          <p id="selected-listing-description" className="restock-confirm-note">
            Adding this doesn&apos;t change your stock. Confirm what one purchase contains so orders
            and deliveries are counted correctly.
          </p>
          <div className="restock-confirm-fields">
            <div className="restock-confirm-field">
              <label className="restock-confirm-label" htmlFor="restock-confirm-pack">
                Units in one purchase
              </label>
              <Input
                id="restock-confirm-pack"
                type="number"
                inputMode="numeric"
                min={1}
                max={10000}
                step={1}
                placeholder="e.g. 12"
                value={pack}
                onChange={(event) => setPack(event.target.value)}
              />
              <span className="restock-confirm-hint">A 12-pack is 12.</span>
            </div>
            {lockedUnit ? (
              <div className="restock-confirm-field">
                <span className="restock-confirm-label">Count stock in</span>
                <span className="restock-confirm-fixed">{lockedUnit}</span>
                <span className="restock-confirm-hint">Set on {buyingFor?.displayName}.</span>
              </div>
            ) : (
              <div className="restock-confirm-field">
                <label className="restock-confirm-label" htmlFor="restock-confirm-unit">
                  Count stock in
                </label>
                <select
                  id="restock-confirm-unit"
                  className="restock-confirm-select"
                  value={showOtherUnit ? OTHER_UNIT : unit}
                  onChange={(event) => {
                    if (event.target.value === OTHER_UNIT) {
                      setOtherUnit(true);
                      setUnit('');
                    } else {
                      setOtherUnit(false);
                      setUnit(event.target.value);
                    }
                  }}
                >
                  {COMMON_UNITS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                  <option value={OTHER_UNIT}>Other…</option>
                </select>
                {showOtherUnit ? (
                  <Input
                    aria-label="Other counting unit"
                    maxLength={32}
                    autoFocus
                    placeholder="e.g. tube"
                    value={unit}
                    onChange={(event) => setUnit(event.target.value)}
                  />
                ) : null}
                <span className="restock-confirm-hint">How you count it on the shelf.</span>
              </div>
            )}
          </div>
          {Number.isInteger(Number(pack)) && Number(pack) >= 1 && unit.trim() ? (
            <p className="restock-confirm-summary">
              One purchase adds <strong>{countOf(Number(pack), unit.trim())}</strong> to your count
              when it arrives.
            </p>
          ) : null}
          {buyingFor ? (
            <div className="restock-confirm-target">
              <span className="restock-confirm-target-name">
                Adding to your item: <strong>{buyingFor.displayName}</strong>
              </span>
              <label className="restock-confirm-check">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(event) => setConfirmed(event.target.checked)}
                />
                <span>
                  Same product
                  {unit.trim() ? `, counted in ${countOf(2, unit.trim()).replace(/^2 /, '')}` : ''}.
                </span>
              </label>
            </div>
          ) : null}
          {message ? (
            <p role="alert" className="restock-confirm-error">
              {message}
            </p>
          ) : null}
          <div className="restock-confirm-actions">
            <button
              type="button"
              className="pm-btn is-ghost"
              disabled={adding !== null}
              onClick={() => setSelected(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="pm-btn is-primary"
              disabled={
                adding !== null ||
                !Number.isInteger(Number(pack)) ||
                Number(pack) < 1 ||
                Number(pack) > 10000 ||
                !unit.trim() ||
                (!!buyingFor && !confirmed)
              }
              onClick={() => {
                if (selected) void add(selected);
              }}
            >
              {adding ? 'Adding…' : 'Confirm product and add'}
            </button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
