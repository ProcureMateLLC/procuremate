import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * WP-C — the additive bearer transport. These tests pin the load-bearing
 * guarantee: when no Authorization header is present the cookie path is taken
 * exactly as before (web byte-identical), and when a Bearer token is present the
 * client is bound to that JWT and cookies are skipped.
 */

const headersMock = vi.fn();
const cookiesMock = vi.fn();
vi.mock('next/headers', () => ({
  headers: () => headersMock(),
  cookies: () => cookiesMock(),
}));

const createServerClientMock = vi.fn();
vi.mock('@supabase/ssr', () => ({
  createServerClient: (...args: unknown[]) => createServerClientMock(...args),
}));

import { bearerToken, createClient } from '../server';

function mockHeaders(map: Record<string, string>) {
  headersMock.mockResolvedValue({ get: (k: string) => map[k.toLowerCase()] ?? null });
}

interface ClientConfig {
  global?: { headers?: Record<string, string> };
  cookies: { getAll: () => unknown; setAll: () => unknown };
}
function lastConfig(): ClientConfig {
  return createServerClientMock.mock.calls.at(-1)![2] as ClientConfig;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
  cookiesMock.mockResolvedValue({ getAll: () => [], set: () => undefined });
  createServerClientMock.mockReturnValue({ __client: true });
});

describe('bearerToken', () => {
  it('returns null when there is no Authorization header', async () => {
    mockHeaders({});
    expect(await bearerToken()).toBeNull();
  });
  it('parses a Bearer token', async () => {
    mockHeaders({ authorization: 'Bearer aaa.bbb.ccc' });
    expect(await bearerToken()).toBe('aaa.bbb.ccc');
  });
  it('is scheme-case-insensitive', async () => {
    mockHeaders({ authorization: 'bearer xyz' });
    expect(await bearerToken()).toBe('xyz');
  });
  it('ignores non-bearer schemes', async () => {
    mockHeaders({ authorization: 'Basic zzz' });
    expect(await bearerToken()).toBeNull();
  });
});

describe('createClient transport selection', () => {
  it('takes the cookie path when no Authorization header (web unchanged)', async () => {
    mockHeaders({});
    await createClient();
    const cfg = lastConfig();
    expect(cfg.global?.headers?.Authorization).toBeUndefined();
    expect(typeof cfg.cookies.getAll).toBe('function');
    expect(cookiesMock).toHaveBeenCalledTimes(1); // cookie store was read
  });

  it('takes the bearer path when Authorization present: binds JWT, skips cookies', async () => {
    mockHeaders({ authorization: 'Bearer tok-123' });
    await createClient();
    const cfg = lastConfig();
    expect(cfg.global?.headers?.Authorization).toBe('Bearer tok-123');
    expect(cfg.cookies.getAll()).toEqual([]); // no-op cookie adapter
    expect(cookiesMock).not.toHaveBeenCalled(); // cookies never read on bearer path
  });
});
