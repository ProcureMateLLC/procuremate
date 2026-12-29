import { describe, it, expect, vi } from 'vitest';
import { loadWaitingRequestCount } from '../waiting-count-load';
import { OPEN_STATUSES } from '../hub-run-load';

function sbWith(count: number | null, error: { message: string } | null = null) {
  const calls: { fn: string; args: unknown[] }[] = [];
  const builder: Record<string, unknown> = {};
  const record =
    (fn: string) =>
    (...args: unknown[]) => {
      calls.push({ fn, args });
      return builder;
    };
  builder.select = record('select');
  builder.eq = record('eq');
  builder.in = record('in');
  builder.or = record('or');
  // Awaiting the builder resolves the query.
  builder.then = (resolve: (v: unknown) => unknown) => resolve({ count, error });
  return { sb: { from: vi.fn(() => builder) } as never, calls };
}

describe('loadWaitingRequestCount', () => {
  it('counts only open requests, using the Requests page status set', async () => {
    const { sb, calls } = sbWith(3);
    await loadWaitingRequestCount(sb, 'org-1');
    expect(calls).toContainEqual({ fn: 'in', args: ['status', OPEN_STATUSES] });
  });

  it('scopes to the organization', async () => {
    const { sb, calls } = sbWith(0);
    await loadWaitingRequestCount(sb, 'org-1');
    expect(calls).toContainEqual({ fn: 'eq', args: ['organization_id', 'org-1'] });
  });

  it('asks for a head-only count rather than the rows', async () => {
    const { sb, calls } = sbWith(0);
    await loadWaitingRequestCount(sb, 'org-1');
    const select = calls.find((c) => c.fn === 'select');
    expect(select?.args[1]).toEqual({ count: 'exact', head: true });
  });

  it('applies the recipient visibility filter when the viewer has a home building', async () => {
    const { sb, calls } = sbWith(2);
    await loadWaitingRequestCount(sb, 'org-1', { userId: 'u1', homeLocationId: 'loc-1' });
    const or = calls.find((c) => c.fn === 'or');
    expect(String(or?.args[0])).toContain('recipient_user_id.eq.u1');
    expect(String(or?.args[0])).toContain('recipient_location_id.eq.loc-1');
  });

  it('does not narrow when the viewer has no home building', async () => {
    // A viewer without a home building sees the whole org — the safe default the
    // hub loader already uses.
    const { sb, calls } = sbWith(5);
    await loadWaitingRequestCount(sb, 'org-1', { userId: 'u1', homeLocationId: null });
    expect(calls.some((c) => c.fn === 'or')).toBe(false);
  });

  it('returns the count', async () => {
    const { sb } = sbWith(7);
    await expect(loadWaitingRequestCount(sb, 'org-1')).resolves.toBe(7);
  });

  it('treats a null count as zero rather than NaN', async () => {
    const { sb } = sbWith(null);
    await expect(loadWaitingRequestCount(sb, 'org-1')).resolves.toBe(0);
  });

  it('throws on a read error instead of silently showing no badge', async () => {
    const { sb } = sbWith(null, { message: 'boom' });
    await expect(loadWaitingRequestCount(sb, 'org-1')).rejects.toThrow('boom');
  });
});
