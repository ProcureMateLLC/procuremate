import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useCart } from '../restock-cart';

const ORG = 'org-1';

/** `packPrice` is what qty multiplies; `unitPrice` is display only. */
const line = (key: string, packPrice: number, packSize = 1) => ({
  key,
  name: `Item ${key}`,
  category: null,
  vendorId: `v-${key}`,
  vendorName: `Vendor ${key}`,
  packPrice,
  packSize,
  unitPrice: packPrice / packSize,
  itemId: `item-${key}`,
  productUrl: `https://www.amazon.com/dp/B0000000${key}`,
  recId: `rec-${key}`,
});

beforeEach(() => window.localStorage.clear());
afterEach(() => window.localStorage.clear());

describe('useCart', () => {
  it('adds, updates qty, and derives units/total/count', () => {
    const { result } = renderHook(() => useCart(ORG));

    act(() => result.current.add(line('a', 2), 3));
    expect(result.current.count).toBe(1);
    expect(result.current.units).toBe(3);
    expect(result.current.total).toBe(6);
    expect(result.current.lines[0]?.itemId).toBe('item-a');

    // Re-adding replaces qty (the modal is the source of truth).
    act(() => result.current.add(line('a', 2), 5));
    expect(result.current.units).toBe(5);

    act(() => result.current.setQty('a', 2));
    expect(result.current.units).toBe(2);
  });

  it('holds a line to the 100 packs one order can carry, on add and on edit', () => {
    const { result } = renderHook(() => useCart(ORG));

    act(() => result.current.add(line('a', 2), 250));
    expect(result.current.units).toBe(100);

    act(() => result.current.setQty('a', 101));
    expect(result.current.units).toBe(100);

    act(() => result.current.setQty('a', 99));
    expect(result.current.units).toBe(99);
  });

  it('totals whole packs, not units — the bug that under-charged by the pack size', () => {
    const { result } = renderHook(() => useCart(ORG));
    // A 21-count bottle at $13.23: two bottles cost $26.46, NOT 2 x $0.63.
    act(() => result.current.add(line('amox', 13.23, 21), 2));
    expect(result.current.total).toBeCloseTo(26.46, 2);
    expect(result.current.lines[0]?.unitPrice).toBeCloseTo(0.63, 2);
  });

  it('strands a cart saved under the old per-unit semantics', () => {
    // A v1 line has no packPrice; read under v2 rules it would price a whole
    // pack at the per-unit price. The version bump must orphan it entirely.
    window.localStorage.setItem(
      'pm:restock-cart:v1:org-1',
      JSON.stringify({
        a: { key: 'a', name: 'Old', itemId: 'i', qty: 21, unitPrice: 0.63 },
      }),
    );
    const { result } = renderHook(() => useCart(ORG));
    expect(result.current.count).toBe(0);
  });

  it('setQty to zero removes the line; remove and clear empty the cart', () => {
    const { result } = renderHook(() => useCart(ORG));
    act(() => result.current.add(line('a', 2), 1));
    act(() => result.current.add(line('b', 4), 2));
    expect(result.current.count).toBe(2);

    act(() => result.current.setQty('a', 0));
    expect(result.current.count).toBe(1);

    act(() => result.current.remove('b'));
    expect(result.current.count).toBe(0);

    act(() => result.current.add(line('c', 1), 1));
    act(() => result.current.clear());
    expect(result.current.count).toBe(0);
  });

  it('persists to localStorage and rehydrates a fresh hook', () => {
    const first = renderHook(() => useCart(ORG));
    act(() => first.result.current.add(line('a', 3), 2));
    first.unmount();

    // A brand-new hook (e.g. after a navigation) must see the cart again.
    const second = renderHook(() => useCart(ORG));
    expect(second.result.current.count).toBe(1);
    expect(second.result.current.units).toBe(2);
  });

  it('does not read another org’s cart', () => {
    const a = renderHook(() => useCart(ORG));
    act(() => a.result.current.add(line('a', 3), 2));
    a.unmount();

    const other = renderHook(() => useCart('org-2'));
    expect(other.result.current.count).toBe(0);
  });

  it('discards a corrupt persisted payload instead of throwing', () => {
    window.localStorage.setItem('pm:restock-cart:v2:org-1', '{ not valid json');
    const { result } = renderHook(() => useCart(ORG));
    expect(result.current.count).toBe(0);
  });

  it('discards a payload whose lines are the wrong shape', () => {
    window.localStorage.setItem(
      'pm:restock-cart:v2:org-1',
      JSON.stringify({ a: { key: 'a', name: 'x' /* missing itemId/qty/packPrice */ } }),
    );
    const { result } = renderHook(() => useCart(ORG));
    expect(result.current.count).toBe(0);
  });
});
