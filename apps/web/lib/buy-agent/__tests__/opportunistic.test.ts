import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  runOpportunisticSweep,
  selectOpportunisticCandidates,
  type OpportunisticItem,
} from '../opportunistic';
import { resetEnvCache } from '@/lib/env';
import { UpstreamQuotaError } from '@/lib/api/upstream-quota';

function oppItem(id: string, overrides: Partial<OpportunisticItem> = {}): OpportunisticItem {
  return {
    id,
    canonicalItemId: 'c-' + id,
    displayName: 'Item ' + id,
    brand: null,
    category: null,
    identifiers: [],
    currentUnitPrice: 10,
    quantityOnHand: 50,
    reorderPoint: 10,
    primaryVendor: null,
    hasActiveRec: false,
    ...overrides,
  };
}

describe('selectOpportunisticCandidates', () => {
  it('keeps only well-stocked, priced items with no active rec', () => {
    const items = [
      oppItem('a'), // well-stocked, priced, no rec → keep
      oppItem('low', { quantityOnHand: 5, reorderPoint: 10 }), // at/below threshold → drop
      oppItem('noprice', { currentUnitPrice: null }), // no baseline → drop
      oppItem('hasrec', { hasActiveRec: true }), // already has a rec → drop
    ];
    const out = selectOpportunisticCandidates(items);
    expect(out.map((i) => i.id)).toEqual(['a']);
  });

  it('sorts by estimated spend (qty × price) descending', () => {
    const items = [
      oppItem('small', { currentUnitPrice: 1, quantityOnHand: 20, reorderPoint: 5 }), // 20
      oppItem('big', { currentUnitPrice: 5, quantityOnHand: 100, reorderPoint: 5 }), // 500
    ];
    expect(selectOpportunisticCandidates(items).map((i) => i.id)).toEqual(['big', 'small']);
  });
});

describe('runOpportunisticSweep — killswitch (flag off)', () => {
  const original = process.env.OPPORTUNISTIC_BUY_ENABLED;
  beforeEach(() => {
    // The flag defaults to ON (2026-06-09); the killswitch path needs it
    // set off explicitly.
    process.env.OPPORTUNISTIC_BUY_ENABLED = 'false';
    resetEnvCache();
  });
  afterEach(() => {
    if (original === undefined) delete process.env.OPPORTUNISTIC_BUY_ENABLED;
    else process.env.OPPORTUNISTIC_BUY_ENABLED = original;
    resetEnvCache();
  });

  it('does NOTHING when the flag is off — zero research calls, no rows', async () => {
    const research = vi.fn();
    const loadItems = vi.fn();
    const rpc = vi.fn();
    const sb = { rpc } as never;

    const res = await runOpportunisticSweep(sb, 'org-1', { research, loadItems });

    expect(res.ran).toBe(false);
    expect(res.reason).toBe('disabled');
    expect(research).not.toHaveBeenCalled();
    expect(loadItems).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('runOpportunisticSweep — flag on', () => {
  const original = process.env.OPPORTUNISTIC_BUY_ENABLED;
  beforeEach(() => {
    process.env.OPPORTUNISTIC_BUY_ENABLED = 'true';
    process.env.OPPORTUNISTIC_MAX_ITEMS_PER_RUN = '2';
    resetEnvCache();
  });
  afterEach(() => {
    if (original === undefined) delete process.env.OPPORTUNISTIC_BUY_ENABLED;
    else process.env.OPPORTUNISTIC_BUY_ENABLED = original;
    delete process.env.OPPORTUNISTIC_MAX_ITEMS_PER_RUN;
    resetEnvCache();
  });

  it('hits the circuit breaker and aborts (no research) when candidates exceed the cap', async () => {
    const research = vi.fn();
    const rpc = vi.fn();
    const sb = { rpc } as never;
    // 3 candidates, cap is 2 → circuit breaker.
    const loadItems = vi.fn().mockResolvedValue([oppItem('a'), oppItem('b'), oppItem('c')]);
    const markSwept = vi.fn().mockResolvedValue(undefined);

    const res = await runOpportunisticSweep(sb, 'org-1', {
      research,
      loadItems,
      getLastSweepAt: () => Promise.resolve(0),
      markSwept,
      now: 1_000_000_000_000,
    });

    expect(res.reason).toBe('circuit_breaker');
    expect(res.ran).toBe(false);
    expect(research).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    // The attempt is still marked, so the interval gate rate-limits repeated
    // breaker trips instead of reloading the whole inventory every invocation.
    expect(markSwept).toHaveBeenCalledWith(sb, 'org-1', 1_000_000_000_000);
  });

  it('researches within the cap and writes savings recs', async () => {
    const research = vi.fn().mockResolvedValue({
      vendorName: 'CheapCo',
      unitPrice: 7,
      packSize: 1,
      shipping: 0,
    });
    const rpc = vi.fn().mockResolvedValue({ error: null });
    const sb = { rpc } as never;
    const loadItems = vi.fn().mockResolvedValue([oppItem('a'), oppItem('b')]);

    const res = await runOpportunisticSweep(sb, 'org-1', {
      research,
      loadItems,
      getLastSweepAt: () => Promise.resolve(0),
      markSwept: () => Promise.resolve(),
      now: 1_000_000_000_000,
    });

    expect(res.ran).toBe(true);
    expect(res.researched).toBe(2);
    expect(res.created).toBe(2);
    expect(rpc).toHaveBeenCalledWith(
      'engine_upsert_savings_rec',
      expect.objectContaining({ p_source: 'engine v1 opportunistic' }),
    );
  });

  it('stops remaining item research when upstream quota is exhausted', async () => {
    process.env.OPPORTUNISTIC_MAX_ITEMS_PER_RUN = '3';
    resetEnvCache();
    const research = vi
      .fn()
      .mockResolvedValueOnce({
        vendorName: 'CheapCo',
        unitPrice: 7,
        packSize: 1,
        shipping: 0,
      })
      .mockRejectedValueOnce(new UpstreamQuotaError())
      .mockResolvedValueOnce({
        vendorName: 'CheapCo',
        unitPrice: 7,
        packSize: 1,
        shipping: 0,
      });
    const rpc = vi.fn().mockResolvedValue({ error: null });
    const sb = { rpc } as never;
    const loadItems = vi.fn().mockResolvedValue([oppItem('a'), oppItem('b'), oppItem('c')]);
    const markSwept = vi.fn().mockResolvedValue(undefined);

    await expect(
      runOpportunisticSweep(sb, 'org-1', {
        research,
        loadItems,
        getLastSweepAt: () => Promise.resolve(0),
        markSwept,
        now: 1_000_000_000_000,
      }),
    ).rejects.toBeInstanceOf(UpstreamQuotaError);
    expect(research).toHaveBeenCalledTimes(2);
    expect(markSwept).not.toHaveBeenCalled();
  });

  it('respects the minimum interval between sweeps', async () => {
    process.env.OPPORTUNISTIC_MIN_INTERVAL_HOURS = '24';
    const research = vi.fn();
    const loadItems = vi.fn();
    const sb = { rpc: vi.fn() } as never;
    const now = 1_000_000_000_000;

    const res = await runOpportunisticSweep(sb, 'org-1', {
      research,
      loadItems,
      getLastSweepAt: () => Promise.resolve(now - 3_600_000), // 1h ago < 24h
      now,
    });

    expect(res.reason).toBe('too_soon');
    expect(loadItems).not.toHaveBeenCalled();
    expect(research).not.toHaveBeenCalled();
    delete process.env.OPPORTUNISTIC_MIN_INTERVAL_HOURS;
  });
});
