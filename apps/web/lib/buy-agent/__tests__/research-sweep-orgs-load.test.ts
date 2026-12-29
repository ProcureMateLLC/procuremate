import { describe, expect, it } from 'vitest';
import { KEYSET_PAGE_SIZE } from '@/lib/supabase/read-all-pages';
import {
  loadNewestQuoteAt,
  loadResearchSweepFacts,
  loadSweepStamps,
} from '../research-sweep-orgs-load';

interface Page {
  data: unknown[] | null;
  error: { message: string } | null;
}

/**
 * A Supabase stand-in: each `from(table)` read records its query chain and
 * answers with that table's next page (an empty page once they run out).
 */
function fakeSupabase(pages: Record<string, Page[]>) {
  const calls: Record<string, [string, unknown[]][]> = {};
  const served: Record<string, number> = {};
  const from = (table: string) => {
    const log = (calls[table] ??= []);
    const builder: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'is', 'gt', 'order', 'limit']) {
      builder[method] = (...args: unknown[]) => {
        log.push([method, args]);
        return builder;
      };
    }
    builder.then = (resolve: (page: Page) => unknown, reject: (err: unknown) => unknown) => {
      const n = served[table] ?? 0;
      served[table] = n + 1;
      return Promise.resolve(pages[table]?.[n] ?? { data: [], error: null }).then(resolve, reject);
    };
    return builder;
  };
  return { client: { from } as never, calls };
}

const ok = (data: unknown[]): Page => ({ data, error: null });

describe('loadResearchSweepFacts', () => {
  it('reads each workspace’s billing state and counts only members not removed', async () => {
    const db = fakeSupabase({
      organizations: [
        ok([
          {
            id: 'org-a',
            deleted_at: null,
            billing_status: 'active',
            trial_ends_at: '2026-08-13T00:00:00.000Z',
            has_payment_method: true,
          },
          {
            id: 'org-b',
            deleted_at: '2026-05-25T00:00:00.000Z',
            billing_status: 'trialing',
            trial_ends_at: '2026-08-13T00:00:00.000Z',
            has_payment_method: false,
          },
        ]),
      ],
      users: [
        ok([
          { id: 'u1', organization_id: 'org-a' },
          { id: 'u2', organization_id: 'org-a' },
        ]),
      ],
    });

    await expect(loadResearchSweepFacts(db.client)).resolves.toEqual([
      {
        id: 'org-a',
        deletedAt: null,
        billingStatus: 'active',
        trialEndsAt: '2026-08-13T00:00:00.000Z',
        hasPaymentMethod: true,
        activeMembers: 2,
      },
      {
        id: 'org-b',
        deletedAt: '2026-05-25T00:00:00.000Z',
        billingStatus: 'trialing',
        trialEndsAt: '2026-08-13T00:00:00.000Z',
        hasPaymentMethod: false,
        activeMembers: 0,
      },
    ]);
    expect(db.calls.users).toContainEqual(['is', ['removed_at', null]]);
  });

  it('reads every page, past the API’s 1,000-row cap', async () => {
    const firstPage = Array.from({ length: KEYSET_PAGE_SIZE }, (_, n) => ({
      id: `u${String(n).padStart(4, '0')}`,
      organization_id: 'org-a',
    }));
    const db = fakeSupabase({
      organizations: [
        ok([
          {
            id: 'org-a',
            deleted_at: null,
            billing_status: 'active',
            trial_ends_at: '2026-08-13T00:00:00.000Z',
            has_payment_method: false,
          },
        ]),
      ],
      users: [ok(firstPage), ok([{ id: 'u9999', organization_id: 'org-a' }])],
    });

    const [facts] = await loadResearchSweepFacts(db.client);
    expect(facts?.activeMembers).toBe(KEYSET_PAGE_SIZE + 1);
    expect(db.calls.users).toContainEqual(['gt', ['id', firstPage.at(-1)?.id]]);
  });

  it('fails rather than plan from a partial list when a read fails', async () => {
    const db = fakeSupabase({
      organizations: [{ data: null, error: { message: 'db down' } }],
    });
    await expect(loadResearchSweepFacts(db.client)).rejects.toThrow('db down');
  });
});

describe('loadSweepStamps', () => {
  it('reads the stamp this sweep writes, by workspace', async () => {
    const db = fakeSupabase({
      org_settings: [
        ok([
          { organization_id: 'org-a', value: '2026-10-30T06:00:00.000Z' },
          { organization_id: 'org-b', value: 42 },
        ]),
      ],
    });

    const stamps = await loadSweepStamps(db.client, 'buy.last_discovery_at');
    // An unreadable stamp counts as never swept, so it is left out.
    expect([...stamps]).toEqual([['org-a', Date.parse('2026-10-30T06:00:00.000Z')]]);
    expect(db.calls.org_settings).toContainEqual(['eq', ['key', 'buy.last_discovery_at']]);
  });
});

describe('loadNewestQuoteAt', () => {
  it('keeps each workspace’s newest current quote', async () => {
    const db = fakeSupabase({
      vendor_prices: [
        ok([
          { id: 'p1', organization_id: 'org-a', quoted_at: '2026-01-01T00:00:00.000Z' },
          { id: 'p2', organization_id: 'org-a', quoted_at: '2026-09-01T00:00:00.000Z' },
          { id: 'p3', organization_id: 'org-b', quoted_at: '2026-02-01T00:00:00.000Z' },
        ]),
      ],
    });

    const newest = await loadNewestQuoteAt(db.client);
    expect(newest.get('org-a')).toBe(Date.parse('2026-09-01T00:00:00.000Z'));
    expect(newest.get('org-b')).toBe(Date.parse('2026-02-01T00:00:00.000Z'));
    expect(db.calls.vendor_prices).toContainEqual(['eq', ['is_current', true]]);
  });
});
