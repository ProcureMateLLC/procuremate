'use client';
import { useReducer, useMemo, useEffect, useRef } from 'react';
import { MAX_PACKS_PER_LINE, type CartLine } from '@/lib/buy/checkout-model';

/**
 * Client-side Restock cart. One line per product, keyed by the card's canonical
 * key; choosing a store sets the vendor + unit price. Each line also carries the
 * identifiers checkout needs to place a real order (itemId, productUrl, recId).
 *
 * Persisted to localStorage under an org-scoped, versioned key so it survives a
 * navigation, a filter change, or a search keystroke — all of which re-render or
 * replace the tree. Placing the order is a real server call (see the drawer);
 * the cart itself is just the staging area.
 */
export type Cart = Record<string, CartLine>;

type Action =
  | { type: 'add'; line: Omit<CartLine, 'qty'>; qty: number }
  | { type: 'setQty'; key: string; qty: number }
  | { type: 'remove'; key: string }
  | { type: 'clear' }
  | { type: 'hydrate'; cart: Cart };

function reducer(cart: Cart, action: Action): Cart {
  switch (action.type) {
    case 'add': {
      const { line, qty } = action;
      // Re-adding replaces the vendor/price and sets the quantity to the new qty
      // (the modal is the source of truth when it hands us a store + count).
      return {
        ...cart,
        [line.key]: { ...line, qty: Math.min(MAX_PACKS_PER_LINE, Math.max(1, qty)) },
      };
    }
    case 'setQty': {
      if (action.qty <= 0) {
        const next = { ...cart };
        delete next[action.key];
        return next;
      }
      const existing = cart[action.key];
      if (!existing) return cart;
      return {
        ...cart,
        [action.key]: { ...existing, qty: Math.min(MAX_PACKS_PER_LINE, action.qty) },
      };
    }
    case 'remove': {
      const next = { ...cart };
      delete next[action.key];
      return next;
    }
    case 'clear':
      return {};
    case 'hydrate':
      return action.cart;
  }
}

// v2: `qty` changed meaning from units to PACKS and lines gained packPrice.
// A stored v1 cart read under v2 rules would price whole packs at the per-unit
// price, so the key is bumped to strand it rather than reinterpret it.
const STORAGE_VERSION = 'v2';
const storageKey = (organizationId: string) =>
  `pm:restock-cart:${STORAGE_VERSION}:${organizationId}`;

/** Read the persisted cart, discarding anything corrupt or from another shape. */
function readStored(organizationId: string): Cart {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(storageKey(organizationId));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    // Shallow shape-check each line; drop the whole payload if any line is wrong,
    // so a schema change (a renamed/removed field) can never resurrect a bad line.
    const out: Cart = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const l = value as Partial<CartLine>;
      if (
        typeof l.key !== 'string' ||
        typeof l.name !== 'string' ||
        typeof l.itemId !== 'string' ||
        typeof l.qty !== 'number' ||
        typeof l.packPrice !== 'number' ||
        typeof l.packSize !== 'number' ||
        typeof l.unitPrice !== 'number'
      ) {
        return {};
      }
      out[key] = l as CartLine;
    }
    return out;
  } catch {
    // Malformed JSON, or localStorage blocked (Safari private mode reads throw).
    return {};
  }
}

export function useCart(organizationId: string) {
  // Init EMPTY so the first client render matches the server (which has no
  // localStorage) — reading storage in the initializer causes a hydration
  // mismatch and React 19 then discards the restored cart. We hydrate from
  // storage in the effect below instead, after mount.
  const [cart, dispatch] = useReducer(reducer, {});

  // Hydrate from storage after mount, and re-hydrate when the org changes (a
  // workspace switch must not leak a cart).
  useEffect(() => {
    dispatch({ type: 'hydrate', cart: readStored(organizationId) });
  }, [organizationId]);

  // Persist on every change. Skip the very first run: it fires with the empty
  // pre-hydration state and would clobber a stored cart before the hydrate
  // dispatch above lands. Wrapped: Safari private mode throws on write.
  const skipFirstPersist = useRef(true);
  useEffect(() => {
    if (skipFirstPersist.current) {
      skipFirstPersist.current = false;
      return;
    }
    try {
      window.localStorage.setItem(storageKey(organizationId), JSON.stringify(cart));
    } catch {
      /* storage unavailable — the cart still works for this session. */
    }
  }, [cart, organizationId]);

  const derived = useMemo(() => {
    const lines = Object.values(cart);
    // `units` is the badge count — packs in the cart, which is what the user
    // added and what the drawer lists.
    const units = lines.reduce((s, l) => s + l.qty, 0);
    const total = lines.reduce((s, l) => s + l.qty * l.packPrice, 0);
    return { lines, units, total, count: lines.length };
  }, [cart]);

  return {
    cart,
    ...derived,
    add: (line: Omit<CartLine, 'qty'>, qty: number) => dispatch({ type: 'add', line, qty }),
    setQty: (key: string, qty: number) => dispatch({ type: 'setQty', key, qty }),
    remove: (key: string) => dispatch({ type: 'remove', key }),
    clear: () => dispatch({ type: 'clear' }),
  };
}

export type CartApi = ReturnType<typeof useCart>;
