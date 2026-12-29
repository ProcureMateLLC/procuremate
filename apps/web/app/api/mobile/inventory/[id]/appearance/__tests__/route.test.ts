import { NextRequest } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  version: vi.fn(),
  limited: vi.fn(),
  forbidden: vi.fn(() => {
    throw new Error('Tombstone must not access storage or the database');
  }),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/mobile/version', () => ({ requireMobileApiVersion: mocks.version }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.limited,
  rateLimiters: { standard: 'standard' },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.forbidden }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: mocks.forbidden,
  createServiceClient: mocks.forbidden,
}));
vi.mock('@/lib/storage/archive-scan', () => ({ archiveScanImage: mocks.forbidden }));
vi.mock('@/lib/uploads/server', () => ({
  downloadOwnedUpload: mocks.forbidden,
  removeOwnedUpload: mocks.forbidden,
}));
vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: mocks.forbidden }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: mocks.forbidden }));
vi.mock('@/lib/mobile/bootstrap', () => ({
  MOBILE_SERVER_CAPABILITIES: { review_decision: false },
}));

import { POST } from '../route';

// Exact response schema used by already-installed phones.
const resultSchema = z
  .object({
    appearance_enrollment: z
      .object({
        status: z.enum(['not_requested', 'complete', 'partial', 'not_enrolled']),
        requested: z.number(),
        enrolled: z.number(),
        existing: z.number(),
        failed: z.number(),
        code: z.string().optional(),
        message: z.string().optional(),
        action: z.string().optional(),
      })
      .strict(),
  })
  .strict();
const expected = {
  appearance_enrollment: {
    status: 'not_enrolled',
    requested: 1,
    enrolled: 0,
    existing: 0,
    failed: 0,
    code: 'reference_photos_retired',
    message:
      'Reference photos are no longer needed. The camera reads each product’s label on its own.',
  },
};
const call = (body = '{}') => {
  const request = new NextRequest(
    'https://procuremate.test/api/mobile/inventory/old-item/appearance',
    { method: 'POST', body, headers: { 'content-type': 'application/json' } },
  );
  const json = vi.spyOn(request, 'json');
  return { response: POST(request), json };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1', role: 'staff' });
  mocks.version.mockReturnValue(null);
  mocks.limited.mockResolvedValue(null);
});

it('requires a session before version and rate checks', async () => {
  mocks.session.mockResolvedValue(null);
  expect((await call().response).status).toBe(401);
  expect(mocks.version).not.toHaveBeenCalled();
  expect(mocks.limited).not.toHaveBeenCalled();
});
it('returns the version gate before checking rate limits', async () => {
  mocks.version.mockReturnValue(new Response(null, { status: 426 }));
  expect((await call().response).status).toBe(426);
  expect(mocks.limited).not.toHaveBeenCalled();
});
it('retains the standard per-user rate limit', async () => {
  mocks.limited.mockResolvedValue(new Response(null, { status: 429 }));
  expect((await call().response).status).toBe(429);
  expect(mocks.limited).toHaveBeenCalledWith('standard', 'user-1');
});
it.each(['{}', '{bad json', '{"upload_key":"org-1/user-1/scans/archived-original.jpg"}'])(
  'answers a stale phone without reading or deleting its upload: %s',
  async (body) => {
    const pending = call(body);
    const response = await pending.response;
    expect(response.status).toBe(200);
    const envelope = (await response.json()) as { ok: boolean; data: unknown };
    expect(envelope.ok).toBe(true);
    expect(resultSchema.parse(envelope.data)).toEqual(expected);
    expect(pending.json).not.toHaveBeenCalled();
    expect(mocks.forbidden).not.toHaveBeenCalled();
  },
);
