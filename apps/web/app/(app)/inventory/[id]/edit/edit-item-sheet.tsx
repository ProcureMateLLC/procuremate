'use client';

/**
 * Edit-item sheet — mirrors the visual structure of AddItemSheet's "Type it in"
 * flow so editing feels like the same product as adding. Same `.ai-sheet-*` /
 * `.ai-step-*` / `.ai-cat-*` / `.ai-unit` classes, same Footer pattern.
 *
 * PATCHes /api/inventory/[id] with the changed metadata fields
 *   (display_name, category, reorder_point, primary_vendor, and `unit`
 *   only when the person picked a different one), and
 * — when the on-hand count changes — posts the delta to
 * /api/inventory/[id]/adjust so the change lands on the inventory ledger
 * (apply_inventory_change) instead of overwriting quantity_on_hand directly.
 */

import { useEffect, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';
import { CategoryIcon, CATEGORIES, type CategoryKey } from '@/components/inventory/category-icon';
import {
  CAMERA_PACKAGE_WORDS,
  cameraCanCountIn,
  cameraUnitKey,
} from '@/lib/inventory/camera-unit-key';

interface Location {
  id: string;
  name: string;
}

interface Initial {
  displayName: string;
  category: string;
  locationId: string;
  reorderPoint: number | null;
  /** inventory_items.unit as saved for this room; null (or blank) when never set. */
  unit: string | null;
  /** The product's unit (canonical_items.unit_of_measure), shown when `unit` is blank. */
  canonicalUnit: string | null;
  primaryVendor: string;
  brand: string;
  /** inventory_items.unit_cost — what you pay per unit. */
  unitCost: number | null;
  quantityOnHand: number;
}

interface PatchResponse {
  ok: boolean;
  data?: { id: string };
  error?: { message: string };
}

/**
 * The camera gate compares the package word a reading names with the unit the
 * item is counted in (its room unit when set, else the product's, which
 * defaults to `each`), folding only true synonyms (`ea`, plurals, `jar` as
 * `bottle`). So the picker offers the camera's package words first, then the
 * units it never reports (case, pack, lb), which keep the camera from updating
 * the count. Never write a unit the person did not choose: the save sends
 * `unit` only when someone picked a different one.
 */
const UNITS = [...CAMERA_PACKAGE_WORDS, 'case', 'pack', 'lb'] as const;

/** A saved unit, or null when it is missing or blank. */
function nonBlankUnit(value: string | null): string | null {
  return value?.trim() ? value : null;
}

/**
 * The units on the picker: the standard set, plus the room's saved unit while it
 * is something else (a legacy `ea`), so it stays selectable and round-trips.
 */
export function unitChoices(saved: string | null): string[] {
  const standard: string[] = [...UNITS];
  const kept = nonBlankUnit(saved);
  return kept && !standard.includes(kept) ? [...standard, kept] : standard;
}

/**
 * The typed price as the API wants it: null when blank (clear the price) or when
 * the text isn't a usable non-negative amount. Exported so the parse rule is
 * tested once and shared by the dirty check, validation, and the save payload —
 * the field used to be captured and then silently dropped.
 */
export function parsePrice(raw: string): number | null {
  const t = raw.trim().replace(/^\$/, '');
  if (t === '') return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) return null;
  // Deliberately NOT rounded: Number('4.99') is exactly the double the column
  // round-trips, so the dirty check can't flap, and rounding a typed price to
  // cents in float silently turns 34.995 into 34.99.
  return n;
}

function normalizeCategory(raw: string): CategoryKey {
  const lower = raw.toLowerCase();
  const hit = CATEGORIES.find((c) => c.id === lower);
  return hit ? hit.id : 'other';
}

function Chevron() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
    >
      <path d="M6 9l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function EditItemSheet({
  itemId,
  initial,
  locations,
}: {
  itemId: string;
  initial: Initial;
  locations: Location[];
}) {
  const router = useRouter();
  const toast = useToast();

  const [name, setName] = useState(initial.displayName);
  const [category, setCategory] = useState<CategoryKey>(normalizeCategory(initial.category));
  // Stays as loaded (null included) until the person picks a unit.
  const [unit, setUnit] = useState<string | null>(initial.unit);
  // A blank room unit reads as the product's unit; neither means "Not set".
  const roomUnit = nonBlankUnit(unit);
  const shownUnit = roomUnit ?? nonBlankUnit(initial.canonicalUnit);
  // The unit the on-hand count was taken in when the sheet opened.
  const loadedUnit = nonBlankUnit(initial.unit) ?? nonBlankUnit(initial.canonicalUnit);
  const [reorder, setReorder] = useState<string>(
    initial.reorderPoint === null ? '' : String(initial.reorderPoint),
  );
  const [locationId, setLocationId] = useState<string>(initial.locationId);
  const [vendor, setVendor] = useState<string>(initial.primaryVendor);
  const [brand, setBrand] = useState<string>(initial.brand);
  // Price per unit — persisted through set_inventory_unit_cost on save. Blank
  // clears it; the add-item flow writes the same column on create.
  const [price, setPrice] = useState<string>(
    initial.unitCost === null ? '' : String(initial.unitCost),
  );
  const [qty, setQty] = useState<string>(String(initial.quantityOnHand));
  // Three collapsible sections (design A). Item is open by default (the core of an
  // edit); Location and Pricing are hidden until needed and show a summary collapsed.
  const [itemOpen, setItemOpen] = useState(true);
  const [locationOpen, setLocationOpen] = useState(false);
  const [pricingOpen, setPricingOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const itemSummary = [
    name.trim() || 'Unnamed item',
    CATEGORIES.find((c) => c.id === category)?.label,
    qty.trim() ? [qty, shownUnit].filter(Boolean).join(' ') : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const locationName = locations.find((l) => l.id === locationId)?.name ?? null;
  const pricingSummary =
    [
      price.trim() ? `$${price}` : null,
      reorder.trim() ? `reorder ${reorder}` : null,
      vendor.trim() || null,
    ]
      .filter(Boolean)
      .join(' · ') || 'Add price, reorder & vendor';
  const locationSummary = locationName ?? 'Set a location';

  // Dismiss the sheet by returning to wherever the user opened it from (the room
  // in Locations, the item page, a filtered list) instead of force-navigating to
  // the global item route. The old router.replace left a duplicate item entry in
  // history, so pressing back afterward bounced between item copies rather than
  // returning to the room — which read as "it kicked me out." Fall back to the
  // item page when there's no in-app history (deep link / fresh tab).
  const close = () => {
    if (typeof window !== 'undefined' && window.history.length > 1) router.back();
    else router.replace(`/inventory/${itemId}`);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const trimmedName = name.trim();
  const ready = trimmedName.length > 0;
  const qtyChanged = qty.trim() !== '' && Number(qty) !== initial.quantityOnHand;
  // Against the loaded value, so an untouched blank unit is not a change.
  const unitChanged = unit !== null && unit !== initial.unit;
  // A real unit change (not a synonym like jar for bottle) leaves the on-hand count
  // and target in the old unit, so ask for a recount once.
  const askRecount =
    unitChanged && loadedUnit !== null && cameraUnitKey(loadedUnit) !== cameraUnitKey(shownUnit);
  // Only when the change is what lets the camera update the count.
  const cameraNowCounts =
    askRecount && !cameraCanCountIn(loadedUnit) && cameraCanCountIn(shownUnit);
  const dirty =
    trimmedName !== initial.displayName.trim() ||
    category !== normalizeCategory(initial.category) ||
    unitChanged ||
    (reorder === '' ? null : Number(reorder)) !== initial.reorderPoint ||
    locationId !== initial.locationId ||
    vendor.trim() !== initial.primaryVendor.trim() ||
    brand.trim() !== initial.brand.trim() ||
    parsePrice(price) !== initial.unitCost ||
    qtyChanged;

  async function save() {
    if (!ready || busy) return;
    const parsedReorder = reorder.trim() === '' ? null : Number(reorder);
    if (parsedReorder !== null && (!Number.isFinite(parsedReorder) || parsedReorder < 0)) {
      setError('Target level must be a non-negative number.');
      return;
    }
    const newQty = Number(qty);
    if (qty.trim() === '' || !Number.isInteger(newQty) || newQty < 0) {
      setError('On-hand quantity must be a non-negative whole number.');
      return;
    }
    const parsedPrice = parsePrice(price);
    if (price.trim() !== '' && parsedPrice === null) {
      setError('Price per unit must be a non-negative amount.');
      return;
    }
    const qtyDelta = newQty - initial.quantityOnHand;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/inventory/${itemId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          display_name: trimmedName,
          category,
          location_id: locationId === '' ? null : locationId,
          reorder_point: parsedReorder,
          // Omitted unless picked: the update keeps the saved unit for a missing key.
          ...(unitChanged ? { unit } : {}),
          primary_vendor: vendor.trim() === '' ? null : vendor.trim(),
          brand: brand.trim() === '' ? null : brand.trim(),
          unit_cost: parsedPrice,
        }),
      });
      const body = (await res.json().catch(() => null)) as PatchResponse | null;
      if (!res.ok || !body?.ok) {
        setError(body?.error?.message ?? 'Could not save changes.');
        return;
      }
      // Quantity rides the inventory ledger (not a metadata field): post the
      // delta as an adjustment so the change is auditable on the item history.
      if (qtyDelta !== 0) {
        const adj = await fetch(`/api/inventory/${itemId}/adjust`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ delta: qtyDelta, source: 'manual', notes: 'Corrected from edit' }),
        });
        if (!adj.ok) {
          const ab = (await adj.json().catch(() => null)) as { error?: { message: string } } | null;
          setError(ab?.error?.message ?? 'Saved the details, but could not update the quantity.');
          return;
        }
      }
      toast.success(`Updated "${trimmedName}"`);
      // Return to where the user came from (same as cancel) rather than pushing a
      // fresh item entry — pushing left the edit page in history, so "back" from
      // the item page reopened the form. refresh() re-fetches the destination so
      // the saved changes show.
      close();
      router.refresh();
    } catch {
      setError('Something went wrong saving — check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="ai-sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Edit inventory item"
      onClick={close}
    >
      {/* Stop clicks inside the sheet from bubbling to the backdrop's close. */}
      <div className="ai-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="ai-sheet-head">
          <div>
            <div className="ai-sheet-title">Edit item</div>
            <div className="ai-sheet-sub">Update the details and the on-hand count.</div>
          </div>
          <button type="button" className="ai-sheet-close" onClick={close} aria-label="Close">
            <Icon name="close" />
          </button>
        </div>

        <div className="ai-sheet-body">
          {/* Item — collapsible, open by default (the core of an edit). */}
          <div className="ai-sec">
            <button
              type="button"
              className="ai-sec-head"
              onClick={() => setItemOpen((o) => !o)}
              aria-expanded={itemOpen}
            >
              <span className="ai-sec-ic" aria-hidden>
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <path d="M3 7l9-4 9 4-9 4-9-4z" strokeLinejoin="round" />
                  <path d="M3 7v10l9 4 9-4V7" strokeLinejoin="round" />
                </svg>
              </span>
              <span className="ai-sec-tt">
                <span className="ai-sec-n">Item</span>
                <span className="ai-sec-s">{itemSummary}</span>
              </span>
              <span className={itemOpen ? 'ai-sec-chev open' : 'ai-sec-chev'} aria-hidden>
                <Chevron />
              </span>
            </button>
            {itemOpen && (
              <div className="ai-sec-body">
                <div className="ai-step">
                  <div className="ai-step-num">1</div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="ai-step-q">What&apos;s this item called?</div>
                    <input
                      className="ai-name-input"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="e.g. Bottled water"
                      autoFocus
                    />
                  </div>
                </div>

                <div className="ai-step">
                  <div className="ai-step-num">2</div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="ai-step-q">Category</div>
                    <div className="ai-cat-grid">
                      {CATEGORIES.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          className={category === c.id ? 'ai-cat is-on' : 'ai-cat'}
                          onClick={() => setCategory(c.id)}
                        >
                          <span className="ai-cat-icon">
                            <CategoryIcon id={c.id} />
                          </span>
                          <span className="ai-cat-label">{c.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="ai-step">
                  <div className="ai-step-num">3</div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="ai-step-q">Counting unit</div>
                    <div className="ai-unit-row">
                      {unitChoices(initial.unit).map((u) => (
                        <button
                          key={u}
                          type="button"
                          className={unit === u ? 'ai-unit is-on' : 'ai-unit'}
                          aria-pressed={unit === u}
                          onClick={() => setUnit(u)}
                        >
                          {u}
                        </button>
                      ))}
                    </div>
                    {roomUnit === null ? (
                      <div style={{ fontSize: 11, color: 'var(--pm-ink-3)', marginTop: 6 }}>
                        {shownUnit
                          ? `Not set for this room, so it uses the product’s unit: ${shownUnit}.`
                          : 'Not set.'}
                      </div>
                    ) : null}
                    {shownUnit !== null && !cameraCanCountIn(shownUnit) ? (
                      <div className="ai-unit-note" role="note">
                        The camera can’t update this count in “{shownUnit}”. Choose each or the
                        package it comes in, like bottle or box, to let camera changes apply.
                        {askRecount ? null : ' Switching? Recount it in that unit.'}
                      </div>
                    ) : null}
                    {askRecount ? (
                      <div className="ai-unit-note" role="note">
                        {cameraNowCounts ? 'Now the camera can update it. ' : null}
                        Recount on hand and check the target level in “{shownUnit}”.
                      </div>
                    ) : null}
                  </div>
                </div>

                <div className="ai-step">
                  <div className="ai-step-num">4</div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="ai-step-q">How many on hand?</div>
                    <input
                      className="ai-name-input"
                      value={qty}
                      onChange={(e) => setQty(e.target.value.replace(/[^0-9]/g, ''))}
                      inputMode="numeric"
                      placeholder="0"
                    />
                    <div style={{ fontSize: 11, color: 'var(--pm-ink-3)', marginTop: 6 }}>
                      Changing this logs an adjustment on the item&apos;s history.
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Location — collapsible. */}
          <div className="ai-sec" style={{ marginTop: 12 }}>
            <button
              type="button"
              className="ai-sec-head"
              onClick={() => setLocationOpen((o) => !o)}
              aria-expanded={locationOpen}
            >
              <span className="ai-sec-ic" aria-hidden>
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <path
                    d="M12 21s-6-5.3-6-10a6 6 0 0112 0c0 4.7-6 10-6 10z"
                    strokeLinejoin="round"
                  />
                  <circle cx="12" cy="11" r="2" />
                </svg>
              </span>
              <span className="ai-sec-tt">
                <span className="ai-sec-n">Location</span>
                <span className="ai-sec-s">{locationSummary}</span>
              </span>
              <span className={locationOpen ? 'ai-sec-chev open' : 'ai-sec-chev'} aria-hidden>
                <Chevron />
              </span>
            </button>
            {locationOpen && (
              <div className="ai-sec-body">
                <label>
                  <span className="ai-mate-label">Location</span>
                  <select
                    className="ai-mate-input"
                    value={locationId}
                    onChange={(e) => setLocationId(e.target.value)}
                  >
                    {locationId === '' && <option value="">— Select a location —</option>}
                    {locations.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
          </div>

          {/* Price — collapsible, hidden until needed (design A). */}
          <div className="ai-sec" style={{ marginTop: 12 }}>
            <button
              type="button"
              className="ai-sec-head"
              onClick={() => setPricingOpen((o) => !o)}
              aria-expanded={pricingOpen}
            >
              <span className="ai-sec-ic" aria-hidden>
                $
              </span>
              <span className="ai-sec-tt">
                <span className="ai-sec-n">Price &amp; vendor</span>
                <span className="ai-sec-s">{pricingSummary}</span>
              </span>
              <span className={pricingOpen ? 'ai-sec-chev open' : 'ai-sec-chev'} aria-hidden>
                <Chevron />
              </span>
            </button>
            {pricingOpen && (
              <div className="ai-sec-body">
                <div className="ai-price-hero">
                  <div className="ai-price-top">
                    <div>
                      <div className="ai-price-title">Price per {shownUnit ?? 'unit'}</div>
                      <div className="ai-price-help">
                        What you pay now — powers savings tracking.
                      </div>
                    </div>
                    <span className="ai-price-pill">POWERS SAVINGS</span>
                  </div>
                  <div className="ai-money">
                    <span className="ai-money-cur" aria-hidden>
                      $
                    </span>
                    <input
                      className="ai-mate-input ai-money-input"
                      value={price}
                      onChange={(e) => setPrice(e.target.value.replace(/[^0-9.]/g, ''))}
                      inputMode="decimal"
                      placeholder="0.00"
                      aria-label={`Price per ${shownUnit ?? 'unit'}`}
                    />
                    {shownUnit ? (
                      <span className="ai-money-suf" aria-hidden>
                        / {shownUnit}
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className="ai-sec-grid">
                  <label>
                    <span className="ai-mate-label">
                      Reorder when below{shownUnit ? ` (${shownUnit})` : ''}
                    </span>
                    <input
                      className="ai-mate-input"
                      value={reorder}
                      onChange={(e) => setReorder(e.target.value.replace(/[^0-9]/g, ''))}
                      inputMode="numeric"
                      placeholder="e.g. 12"
                    />
                  </label>
                  <label>
                    <span className="ai-mate-label">Primary vendor</span>
                    <input
                      className="ai-mate-input"
                      value={vendor}
                      onChange={(e) => setVendor(e.target.value)}
                      placeholder="e.g. Costco"
                    />
                  </label>
                </div>
                <label>
                  <span className="ai-mate-label">Brand — helps find the best price</span>
                  <input
                    className="ai-mate-input"
                    value={brand}
                    onChange={(e) => setBrand(e.target.value)}
                    placeholder="e.g. Dasani, Kirkland, Great Value"
                  />
                </label>
              </div>
            )}
          </div>

          {error && <div className="ai-error">{error}</div>}
        </div>

        <div className="ai-sheet-foot">
          <button type="button" className="ai-cancel" onClick={close} disabled={busy}>
            Cancel
          </button>
          <div className="ai-summary">
            <span className={dirty && ready ? 'ai-summary-dot is-ready' : 'ai-summary-dot'} />
            {!ready
              ? 'Give the item a name'
              : !dirty
                ? 'No changes yet'
                : `Ready to save · ${CATEGORIES.find((c) => c.id === category)?.label} · ${shownUnit ?? 'unit not set'}`}
          </div>
          <button
            type="button"
            className="ai-submit"
            disabled={busy || !ready || !dirty}
            onClick={() => void save()}
          >
            {busy ? 'Saving…' : 'Save changes'}
            <span
              style={{
                display: 'grid',
                placeItems: 'center',
                color: dirty && ready ? 'var(--pm-teal-300)' : 'var(--pm-ink-3)',
              }}
            >
              <Icon name="chev" width={14} height={14} />
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}

type IconName = 'close' | 'chev';

function Icon({
  name,
  width = 18,
  height = 18,
}: {
  name: IconName;
  width?: number;
  height?: number;
}): ReactNode {
  const common = {
    viewBox: '0 0 24 24',
    width,
    height,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
  } as const;
  switch (name) {
    case 'close':
      return (
        <svg {...common}>
          <path d="m6 6 12 12M18 6 6 18" />
        </svg>
      );
    case 'chev':
      return (
        <svg {...common} strokeWidth={1.8}>
          <path d="m9 6 6 6-6 6" />
        </svg>
      );
  }
}
