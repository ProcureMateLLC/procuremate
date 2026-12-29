import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  computeMaxPriceCents,
  type MobilePlaceOrderInput,
  type MobileStoreOffer,
} from '@procuremate/shared-types';
import { useEffect, useState } from 'react';
import { z } from 'zod';

import { verifiedOfferUrlSchema } from '../../lib/api/actions';
import type { PreferencesStorage } from '../../lib/preferences/store';
import type { MobileProductQueryScope } from '../../lib/query/query-key';

/**
 * The phone's Restock cart (PM-537): the store offers someone chose on Compare
 * stores, kept on the device per account and workspace until they are ordered
 * or the person signs out.
 *
 * A line keeps the price it was chosen at, and checkout sends exactly those
 * prices — the server refuses the order unless the lines add up to the total
 * the person approved. A day-old line is dropped instead, because by then the
 * store's price may have changed.
 */

const STORAGE_PREFIX = '@procuremate/restock-cart:v1';
const MAX_LINE_AGE_MS = 24 * 60 * 60 * 1000;
// The order route accepts 1–100 packs per line.
const MIN_PACKS = 1;
const MAX_PACKS = 100;

export type RestockCartLine = Readonly<{
  itemId: string;
  productName: string;
  vendorId: string;
  vendorName: string;
  retailer: string;
  retailerLabel: string;
  productUrl: string;
  packSize: number;
  /** One pack delivered, before tax, in whole cents — as Compare stores showed it. */
  packPriceCents: number;
  packs: number;
  /** When the line was chosen (epoch ms): the age of its price. */
  addedAt: number;
}>;

export type RestockCartLineInput = Omit<RestockCartLine, 'addedAt'>;

const cartLineSchema: z.ZodType<RestockCartLine> = z
  .object({
    itemId: z.string().uuid(),
    productName: z.string().min(1),
    vendorId: z.string().uuid(),
    vendorName: z.string().min(1),
    retailer: z.string().min(1),
    retailerLabel: z.string().min(1),
    productUrl: verifiedOfferUrlSchema,
    packSize: z.number().int().positive(),
    packPriceCents: z.number().int().nonnegative(),
    packs: z.number().int().min(MIN_PACKS).max(MAX_PACKS),
    addedAt: z.number().int().nonnegative(),
  })
  .strict();

const savedCartSchema = z.array(cartLineSchema);

type CartListener = (lines: readonly RestockCartLine[]) => void;

export interface RestockCart {
  load(scope: MobileProductQueryScope): Promise<readonly RestockCartLine[]>;
  /** Adds the product's line, replacing any line for the same product (one store each). */
  use(
    scope: MobileProductQueryScope,
    line: RestockCartLineInput,
  ): Promise<readonly RestockCartLine[]>;
  setPacks(
    scope: MobileProductQueryScope,
    itemId: string,
    packs: number,
  ): Promise<readonly RestockCartLine[]>;
  remove(
    scope: MobileProductQueryScope,
    itemIds: readonly string[],
  ): Promise<readonly RestockCartLine[]>;
  subscribe(scope: MobileProductQueryScope, listener: CartListener): () => void;
  /** Empties the cart: at sign-out, so no workspace's lines outlive the session. */
  clear(scope: MobileProductQueryScope): Promise<void>;
}

export function createRestockCart(
  storage: PreferencesStorage,
  now: () => number = Date.now,
): RestockCart {
  const listeners = new Map<string, Set<CartListener>>();
  // Every change reads, edits and writes the whole cart, so changes run one at
  // a time; two quick taps must not each overwrite the other's edit.
  let operationTail: Promise<unknown> = Promise.resolve();
  const serialize = <Result>(operation: () => Promise<Result>): Promise<Result> => {
    const result = operationTail.then(operation, operation);
    operationTail = result.catch(() => undefined);
    return result;
  };

  const save = async (
    scope: MobileProductQueryScope,
    lines: readonly RestockCartLine[],
  ): Promise<readonly RestockCartLine[]> => {
    const key = cartKey(scope);
    if (lines.length === 0) await storage.removeItem(key);
    else await storage.setItem(key, JSON.stringify(lines));
    for (const listener of listeners.get(key) ?? []) listener(lines);
    return lines;
  };

  const read = async (scope: MobileProductQueryScope): Promise<readonly RestockCartLine[]> => {
    const key = cartKey(scope);
    const raw = await storage.getItem(key);
    if (raw === null) return [];
    const saved = savedCartSchema.safeParse(parseJson(raw));
    if (!saved.success) {
      // A cart this build cannot read is removed, never half-ordered.
      await storage.removeItem(key);
      return [];
    }
    const at = now();
    const fresh = saved.data.filter((line) => {
      const age = at - line.addedAt;
      return age >= 0 && age <= MAX_LINE_AGE_MS;
    });
    return fresh.length === saved.data.length ? fresh : await save(scope, fresh);
  };

  return {
    load: (scope) => serialize(() => read(scope)),
    use: (scope, input) =>
      serialize(async () => {
        const line = cartLineSchema.parse({
          ...input,
          packs: clampPacks(input.packs),
          addedAt: now(),
        });
        const lines = await read(scope);
        const replaces = lines.some((existing) => existing.itemId === line.itemId);
        return await save(
          scope,
          replaces
            ? lines.map((existing) => (existing.itemId === line.itemId ? line : existing))
            : [...lines, line],
        );
      }),
    setPacks: (scope, itemId, packs) =>
      serialize(async () => {
        const lines = await read(scope);
        if (!lines.some((line) => line.itemId === itemId)) return lines;
        return await save(
          scope,
          lines.map((line) =>
            line.itemId === itemId ? { ...line, packs: clampPacks(packs) } : line,
          ),
        );
      }),
    remove: (scope, itemIds) =>
      serialize(async () => {
        const lines = await read(scope);
        return await save(
          scope,
          lines.filter((line) => !itemIds.includes(line.itemId)),
        );
      }),
    subscribe: (scope, listener) => {
      const key = cartKey(scope);
      const scoped = listeners.get(key) ?? new Set<CartListener>();
      scoped.add(listener);
      listeners.set(key, scoped);
      return () => {
        scoped.delete(listener);
        if (scoped.size === 0) listeners.delete(key);
      };
    },
    clear: (scope) =>
      serialize(async () => {
        await save(scope, []);
      }),
  };
}

export const restockCart = createRestockCart(AsyncStorage);

const EMPTY_CART: readonly RestockCartLine[] = [];

/** The signed-in workspace's cart, kept current as it changes; empty without a workspace. */
export function useRestockCart(
  scope: MobileProductQueryScope | null,
  cart: RestockCart = restockCart,
): readonly RestockCartLine[] {
  const userId = scope?.userId ?? null;
  const organizationId = scope?.organizationId ?? null;
  const key =
    userId === null || organizationId === null ? null : cartKey({ userId, organizationId });
  // Lines are kept with the cart they came from, so a workspace switch can
  // never show the previous workspace's lines while the new cart loads.
  const [shown, setShown] = useState<Readonly<{
    key: string;
    lines: readonly RestockCartLine[];
  }> | null>(null);

  useEffect(() => {
    if (userId === null || organizationId === null) return;
    const current = { userId, organizationId };
    const currentKey = cartKey(current);
    let active = true;
    const show = (lines: readonly RestockCartLine[]) => {
      if (active) setShown({ key: currentKey, lines });
    };
    const unsubscribe = cart.subscribe(current, show);
    // A storage failure keeps whatever is already shown.
    void cart.load(current).then(show, () => undefined);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [cart, userId, organizationId]);

  return shown !== null && shown.key === key ? shown.lines : EMPTY_CART;
}

/**
 * The cart line for a Compare stores offer, or null when the cart cannot order
 * it: a store the order rail cannot use, a listing the store says is
 * unavailable, or one without a product page. Those offers read "Buy at {store}".
 */
export function cartLineFromOffer(
  input: Readonly<{ itemId: string; productName: string; offer: MobileStoreOffer }>,
): RestockCartLineInput | null {
  const { offer } = input;
  if (!offer.orderable || offer.available === false) return null;
  if (offer.productUrl === null || offer.retailer === null || offer.retailerLabel === null) {
    return null;
  }
  return {
    itemId: input.itemId,
    productName: input.productName,
    vendorId: offer.vendorId,
    vendorName: offer.vendorName,
    retailer: offer.retailer,
    retailerLabel: offer.retailerLabel,
    productUrl: offer.productUrl,
    packSize: offer.packSize,
    packPriceCents: offer.packPriceCents,
    packs: offer.suggestedPacks,
  };
}

export type CartStoreGroup = Readonly<{
  retailer: string;
  retailerLabel: string;
  lines: readonly RestockCartLine[];
}>;

/** One order goes to one store: the cart's lines per store, in the order added. */
export function groupCartByStore(lines: readonly RestockCartLine[]): CartStoreGroup[] {
  const groups = new Map<
    string,
    { retailer: string; retailerLabel: string; lines: RestockCartLine[] }
  >();
  for (const line of lines) {
    const group = groups.get(line.retailer);
    if (group === undefined) {
      groups.set(line.retailer, {
        retailer: line.retailer,
        retailerLabel: line.retailerLabel,
        lines: [line],
      });
    } else {
      group.lines.push(line);
    }
  }
  return [...groups.values()];
}

/**
 * The total before tax, and the maximum the person approves: the same integer
 * cents the server computes (`computeMaxPriceCents` from shared-types), so the
 * two can never disagree by a cent.
 */
export function cartTotals(
  lines: readonly RestockCartLine[],
): Readonly<{ totalCents: number; maxCents: number }> {
  const priced = lines.map(pricedLine);
  return { totalCents: computeMaxPriceCents(priced, 0), maxCents: computeMaxPriceCents(priced) };
}

/**
 * The order body for ONE store's lines, exactly as the person approved them.
 * The same lines and building always build the same body, and the server keys
 * the order on it — so a retry re-sends it unchanged and cannot order twice.
 */
export function buildPlaceOrderInput(
  locationId: string,
  lines: readonly RestockCartLine[],
): MobilePlaceOrderInput {
  return {
    locationId,
    approvedTotalCents: cartTotals(lines).totalCents,
    lines: lines.map((line) => ({
      recommendationId: null,
      inventoryItemId: line.itemId,
      productUrl: line.productUrl,
      quantity: line.packs,
      vendorId: line.vendorId,
      packSize: line.packSize,
      unitPriceDollars: line.packPriceCents / 100,
    })),
  };
}

function pricedLine(line: RestockCartLine): { unitPriceCents: number; quantity: number } {
  return { unitPriceCents: line.packPriceCents, quantity: line.packs };
}

function clampPacks(packs: number): number {
  if (!Number.isFinite(packs)) return MIN_PACKS;
  return Math.min(MAX_PACKS, Math.max(MIN_PACKS, Math.round(packs)));
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function cartKey(scope: MobileProductQueryScope): string {
  return `${STORAGE_PREFIX}:${encodeURIComponent(scope.userId)}:${encodeURIComponent(scope.organizationId)}`;
}
