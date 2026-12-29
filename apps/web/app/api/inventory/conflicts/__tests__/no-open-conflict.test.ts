import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const getOpenConflictForItem = vi.fn();
vi.mock('@/lib/inventory/reads', () => ({
  getOpenConflictForItem: (...a: unknown[]) => getOpenConflictForItem(...a) as unknown,
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: vi.fn(), from: vi.fn() }),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: () => Promise.resolve({ userId: 'u-1', organizationId: 'o-1' }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));

import { GET } from '../[id]/route';
import { POST } from '../[id]/resolve/route';

const ITEM = '11111111-1111-4111-8111-111111111111';

// `conflictResolveSchema` is a discriminated union on 'a' | 'b' | 'custom';
// anything else is a Zod error and the handler answers 422 before it ever looks
// for a conflict, which would test nothing.
const req = () => ({ json: () => Promise.resolve({ chosen: 'a' }) }) as unknown as NextRequest;

beforeEach(() => {
  getOpenConflictForItem.mockReset();
  getOpenConflictForItem.mockResolvedValue(null); // no open conflict
});

/**
 * Both handlers answered "no open conflict" with a hand-rolled
 * `Response.json({ error: '<string>', code })` instead of the envelope, in files
 * that use `fail()` a few lines above.
 *
 * `apps/mobile/lib/api-client.ts:37` does
 * `if (!body.ok) throw new ApiError(body.error.message, …)`. Against that shape
 * `body.ok` is undefined (falsy, so it took the throw branch — accidentally
 * right), then read `.message` off a STRING and got `undefined`. The mobile user
 * saw a blank error where the server had sent a perfectly good sentence.
 *
 * The web caller (`components/inventory/conflict-modal.tsx:27,99`) branches on
 * `res.status`, never the body — which is why this went unnoticed, and why the
 * status assertions below matter more than the shape ones. Changing the status
 * would break the surface that currently works.
 */
describe('conflicts routes — "no open conflict" speaks the envelope', () => {
  it('GET keeps its 404 — the web modal branches on status, not the body', async () => {
    const res = await GET(req(), { params: Promise.resolve({ id: ITEM }) });

    expect(res.status).toBe(404);
  });

  it('GET returns the envelope so a client can read error.message', async () => {
    const res = await GET(req(), { params: Promise.resolve({ id: ITEM }) });
    const body = (await res.json()) as {
      ok: boolean;
      error: { message: string; code?: string };
    };

    expect(body.ok).toBe(false);
    expect(body.error.message).toBe('No open conflict for this item');
    expect(body.error.code).toBe('no_open_conflict');
  });

  it('POST resolve keeps its 404', async () => {
    const res = await POST(req(), { params: Promise.resolve({ id: ITEM }) });

    expect(res.status).toBe(404);
  });

  it('POST resolve returns the envelope', async () => {
    const res = await POST(req(), { params: Promise.resolve({ id: ITEM }) });
    const body = (await res.json()) as {
      ok: boolean;
      error: { message: string; code?: string };
    };

    expect(body.ok).toBe(false);
    expect(body.error.message).toBe('No open conflict for this item');
    expect(body.error.code).toBe('no_open_conflict');
  });

  it('never puts the message where the old shape did', async () => {
    // The exact regression: `error` was the string itself, so `.message` was
    // undefined. Pinned so a well-meaning revert to Response.json is caught.
    const res = await GET(req(), { params: Promise.resolve({ id: ITEM }) });
    const body = (await res.json()) as Record<string, unknown>;

    expect(typeof body.error).toBe('object');
    expect(body.code).toBeUndefined();
  });
});
