import { describe, it, expect } from 'vitest';
import {
  type OrderLifecycleStatus,
  lifecyclePill,
  lifecycleActions,
  orderBucket,
  ORDER_BUCKETS,
  ORDER_STATUSES,
} from '../order-lifecycle';

const ALL: OrderLifecycleStatus[] = [
  'active',
  'accepted',
  'purchased',
  'awaiting_receipt',
  'received',
  'reconciled',
  'cancelled',
];

describe('lifecyclePill', () => {
  it('maps the spec tones: active=aqua, awaiting=warn, received=pos, reconciled=neutral', () => {
    expect(lifecyclePill('active').className).toBe('pm-pill is-aqua');
    expect(lifecyclePill('awaiting_receipt').className).toBe('pm-pill is-warn');
    expect(lifecyclePill('received').className).toBe('pm-pill is-pos');
    expect(lifecyclePill('reconciled').className).toBe('pm-pill');
  });
  it('gives every status a non-empty label', () => {
    for (const s of ALL) expect(lifecyclePill(s).label.length).toBeGreaterThan(0);
  });
});

describe('lifecycleActions', () => {
  it('offers approve + deny on active (never auto-order)', () => {
    expect(lifecycleActions('active')).toEqual(['approve', 'deny']);
  });
  it('offers mark-purchased once approved', () => {
    expect(lifecycleActions('accepted')).toEqual(['mark-purchased']);
  });
  it('is read-only for every downstream state', () => {
    for (const s of [
      'purchased',
      'awaiting_receipt',
      'received',
      'reconciled',
      'cancelled',
    ] as const) {
      expect(lifecycleActions(s)).toEqual([]);
    }
  });
});

describe('orderBucket', () => {
  it('buckets everything committed-but-not-arrived as awaiting receipt', () => {
    expect(orderBucket('accepted')).toBe('awaiting_receipt');
    expect(orderBucket('purchased')).toBe('awaiting_receipt');
    expect(orderBucket('awaiting_receipt')).toBe('awaiting_receipt');
  });
  it('buckets arrivals and settled orders on their own', () => {
    expect(orderBucket('received')).toBe('received');
    expect(orderBucket('reconciled')).toBe('reconciled');
  });
  it('excludes non-orders (active recommendation, denied)', () => {
    expect(orderBucket('active')).toBeNull();
    expect(orderBucket('cancelled')).toBeNull();
  });
});

describe('ORDER_BUCKETS', () => {
  it('lists the three sub-filters in order', () => {
    expect(ORDER_BUCKETS.map((b) => b.id)).toEqual(['awaiting_receipt', 'received', 'reconciled']);
  });
});

describe('ORDER_STATUSES', () => {
  it('is every status that buckets into an Orders sub-tab', () => {
    expect(ORDER_STATUSES).toEqual([
      'accepted',
      'purchased',
      'awaiting_receipt',
      'received',
      'reconciled',
    ]);
  });

  it('never includes a status the sub-tabs would drop on the floor', () => {
    for (const s of ORDER_STATUSES) expect(orderBucket(s)).not.toBeNull();
    expect(ORDER_STATUSES).not.toContain('active');
    expect(ORDER_STATUSES).not.toContain('cancelled');
  });
});
