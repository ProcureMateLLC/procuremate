import { describe, it, expect } from 'vitest';
import { deriveItemStatus, statusLabel } from '../status';

describe('deriveItemStatus', () => {
  // ── PM-432: no reorder point → no_target at EVERY quantity ────────────────
  // "Critical"/"Low" are reserved for measurement against a target the user
  // actually set. This supersedes the PM-160 heuristic (par-less items read
  // running_low at qty ≤ 0 and getting_low at ≤ 5).
  it.each<[number, string]>([
    [0, 'null par, empty'],
    [3, 'null par, under the old PM-160 threshold'],
    [50, 'null par, plenty on hand'],
  ])('derives no_target for a par-less item at quantity %s (%s)', (qty) => {
    expect(deriveItemStatus({ quantity_on_hand: qty, reorder_point: null }).status).toBe(
      'no_target',
    );
  });

  it('treats reorder_point 0 the same as unset', () => {
    expect(deriveItemStatus({ quantity_on_hand: 0, reorder_point: 0 }).status).toBe('no_target');
    expect(deriveItemStatus({ quantity_on_hand: 100, reorder_point: 0 }).status).toBe('no_target');
  });

  it('keeps help_me precedence over no_target', () => {
    expect(
      deriveItemStatus({ quantity_on_hand: 0, reorder_point: null, is_help_me: true }).status,
    ).toBe('help_me');
  });

  it('still measures items with a real target against it', () => {
    expect(deriveItemStatus({ quantity_on_hand: 2, reorder_point: 5 }).status).toBe('running_low');
    expect(deriveItemStatus({ quantity_on_hand: 4, reorder_point: 5 }).status).toBe('getting_low');
    expect(deriveItemStatus({ quantity_on_hand: 20, reorder_point: 5 }).status).toBe('plenty');
    expect(deriveItemStatus({ quantity_on_hand: 50, reorder_point: 5 }).status).toBe('overstocked');
  });

  it.each([
    [0, 'running_low'],
    [5, 'running_low'],
    [5.01, 'getting_low'],
    [9.99, 'getting_low'],
    [10, 'plenty'],
    [15, 'plenty'],
    [100, 'overstocked'],
  ] as const)('measures quantity %s against target 10 as %s', (quantity, status) => {
    expect(deriveItemStatus({ quantity_on_hand: quantity, reorder_point: 10 }).status).toBe(status);
  });

  it('leaves days-remaining derivation unchanged for no_target items', () => {
    const withUsage = deriveItemStatus({
      quantity_on_hand: 30,
      reorder_point: null,
      unitsPerDay: 1,
    });
    expect(withUsage.status).toBe('no_target');
    expect(withUsage.daysRemaining).toBe(30);

    const out = deriveItemStatus({ quantity_on_hand: 0, reorder_point: null });
    expect(out.daysRemaining).toBeNull();
    expect(out.daysLabel).toBe('out');
  });

  it('labels no_target as "No target"', () => {
    expect(statusLabel('no_target')).toBe('No target');
  });
});
