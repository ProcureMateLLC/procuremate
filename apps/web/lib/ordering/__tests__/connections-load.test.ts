import { describe, expect, it, vi } from 'vitest';
import { activeConnectionFor, loadConnections } from '../connections-load';
import { logger } from '@/lib/logger';

function sbReturning(rows: unknown[], duplicates: unknown[] = []) {
  const chain = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    neq: vi.fn(() => chain),
    order: () => Promise.resolve({ data: rows, error: null }),
    maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
    limit: () => Promise.resolve({ data: duplicates, error: null }),
  };
  return { from: () => chain } as never;
}

const row = (over: Record<string, unknown> = {}) => ({
  id: 'c-1',
  provider: 'zinc',
  retailer: 'amazon',
  external_ref: 'zn_acct_1',
  status: 'active',
  last_verified_at: null,
  ...over,
});

describe('loadConnections', () => {
  it('drops rows for non-orderable retailers and unknown providers', async () => {
    const conns = await loadConnections(
      sbReturning([
        row(),
        row({ id: 'c-2', retailer: 'medline' }), // not orderable
        row({ id: 'c-3', provider: 'sketchy' }), // unknown provider
      ]),
      'o-1',
    );
    expect(conns.map((c) => c.id)).toEqual(['c-1']);
  });

  // A retired store's connection must not disappear without trace: the row and
  // the provider account handle it points at outlive the code change.
  it('logs and drops a row referencing a retailer we can no longer order from', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const conns = await loadConnections(
      sbReturning([row({ id: 'c-9', retailer: 'costco' })]),
      'o-1',
    );
    // Both halves of the contract: it is reported AND it is still withheld from
    // a UI that has no way to render it.
    expect(conns).toHaveLength(0);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('unsupported retailer'),
      expect.objectContaining({
        subsystem: 'web:ordering',
        organization_id: 'o-1',
        connection_id: 'c-9',
        retailer: 'costco',
      }),
    );
    error.mockRestore();
  });
});

describe('activeConnectionFor', () => {
  it('returns only an ACTIVE connection for the retailer', async () => {
    const active = await activeConnectionFor(sbReturning([row()]), 'o-1', 'amazon');
    expect(active?.id).toBe('c-1');
  });

  // A disabled/needs-reauth account must NOT be used — it would place an order
  // against a dead account (lost order) or the wrong one.
  it('returns null when the only connection is not active', async () => {
    const res = await activeConnectionFor(
      sbReturning([row({ status: 'needs_reauth' })]),
      'o-1',
      'amazon',
    );
    expect(res).toBeNull();
  });

  it('returns null when no connection matches the retailer', async () => {
    const res = await activeConnectionFor(
      sbReturning([row({ retailer: 'walmart' })]),
      'o-1',
      'amazon',
    );
    expect(res).toBeNull();
  });
});

it('never exposes the account handle in connection listings', async () => {
  const result = await loadConnections(sbReturning([row()]), 'o-1');
  expect(JSON.stringify(result)).not.toContain('zn_acct_1');
  expect(result[0]).not.toHaveProperty('externalRef');
});
it('blocks placement against a handle also bound to another organization', async () => {
  expect(
    await activeConnectionFor(sbReturning([row()], [{ id: 'foreign' }]), 'o-1', 'amazon'),
  ).toBeNull();
});
