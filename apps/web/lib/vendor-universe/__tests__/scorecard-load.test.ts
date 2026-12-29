import { describe, expect, it, vi } from 'vitest';
import { loadVendorScorecards } from '../scorecard-load';

const ORG = 'org-1';

function stubSb(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          not: vi.fn().mockReturnValue({
            not: vi.fn().mockResolvedValue({ data: rows, error: null }),
          }),
        }),
      }),
    }),
  } as unknown as Parameters<typeof loadVendorScorecards>[0];
}

describe('loadVendorScorecards', () => {
  it('groups completed lifecycles by vendor and scores them', async () => {
    const sb = stubSb([
      {
        suggested_vendor_id: 'v1',
        expected_qty: 10,
        received_qty: 10,
        purchased_at: '2026-06-01T00:00:00.000Z',
        received_at: '2026-06-03T00:00:00.000Z',
        reconcile_status: 'match',
        suggested_vendor: { name: 'Uline', default_lead_days: 3 },
      },
      {
        suggested_vendor_id: 'v1',
        expected_qty: 10,
        received_qty: 8,
        purchased_at: '2026-06-05T00:00:00.000Z',
        received_at: '2026-06-12T00:00:00.000Z',
        reconcile_status: 'short',
        suggested_vendor: { name: 'Uline', default_lead_days: 3 },
      },
    ]);
    const out = await loadVendorScorecards(sb, ORG);
    const v1 = out.get('v1');
    expect(v1?.vendorName).toBe('Uline');
    expect(v1?.scorecard.orders).toBe(2);
    expect(v1?.scorecard.shortCount).toBe(1);
    expect(v1?.scorecard.confidence).toBe('low');
  });

  it('returns an empty map when there are no completed lifecycles', async () => {
    const out = await loadVendorScorecards(stubSb([]), ORG);
    expect(out.size).toBe(0);
  });
});
