import { beforeEach, describe, expect, it, vi } from 'vitest';

const { loggerErrorMock } = vi.hoisted(() => ({
  loggerErrorMock: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: loggerErrorMock, warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

interface QueryResult {
  count: number | null;
  error: { message: string } | null;
}

/** Records every chained call so a test can assert the exact filters used. */
function makeSupabase(result: QueryResult) {
  const calls: { fn: string; args: unknown[] }[] = [];
  const from = vi.fn(() => {
    const builder: Record<string, unknown> = {};
    const record =
      (fn: string) =>
      (...args: unknown[]) => {
        calls.push({ fn, args });
        return builder;
      };
    builder.select = record('select');
    builder.is = record('is');
    // Awaiting the builder resolves the query — `.is()` is the last call in
    // the real chain.
    builder.then = (resolve: (v: unknown) => unknown) => resolve(result);
    return builder;
  });
  return { sb: { from }, calls };
}

async function freshGetNavStats(sb: unknown) {
  // getNavStats is wrapped in React's cache(); reset the module registry so
  // each test gets its own uncached instance instead of a memoized promise
  // from a previous test.
  vi.resetModules();
  vi.doMock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve(sb) }));
  const mod = await import('../nav-stats');
  return mod.getNavStats;
}

describe('getNavStats', () => {
  beforeEach(() => {
    loggerErrorMock.mockReset();
  });

  it('reports a real zero count as known', async () => {
    const { sb } = makeSupabase({ count: 0, error: null });
    const getNavStats = await freshGetNavStats(sb);

    const stats = await getNavStats();

    expect(stats.totalItems).toBe(0);
    expect(stats.totalItemsKnown).toBe(true);
    expect(loggerErrorMock).not.toHaveBeenCalled();
  });

  it('does not treat a failed count as an empty org', async () => {
    const { sb } = makeSupabase({ count: null, error: { message: 'boom' } });
    const getNavStats = await freshGetNavStats(sb);

    const stats = await getNavStats();

    // The number still collapses to 0 (a safe display default)...
    expect(stats.totalItems).toBe(0);
    // ...but the flag says so, so no consumer may read this as "empty org."
    expect(stats.totalItemsKnown).toBe(false);
  });

  it('logs the error via lib/logger rather than swallowing it', async () => {
    const { sb } = makeSupabase({ count: null, error: { message: 'boom' } });
    const getNavStats = await freshGetNavStats(sb);

    await getNavStats();

    expect(loggerErrorMock).toHaveBeenCalledWith(
      expect.stringContaining('totalItems'),
      expect.objectContaining({ message: 'boom' }),
    );
  });

  it('issues exactly one count, filtered to non-removed rows', async () => {
    const { sb, calls } = makeSupabase({ count: 9, error: null });
    const getNavStats = await freshGetNavStats(sb);

    const stats = await getNavStats();

    expect(stats.totalItems).toBe(9);
    expect(sb.from).toHaveBeenCalledTimes(1);
    const isCalls = calls.filter((c) => c.fn === 'is');
    expect(isCalls).toHaveLength(1);
    expect(isCalls[0]?.args).toEqual(['removed_at', null]);
  });
});
