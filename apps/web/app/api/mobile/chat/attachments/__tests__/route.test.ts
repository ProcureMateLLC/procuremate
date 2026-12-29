// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  upload: vi.fn(),
  limit: vi.fn(),
  locked: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/chat/attachment-upload', () => ({ uploadChatAttachment: mocks.upload }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: mocks.locked }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.limit,
  rateLimiters: { standard: {} },
}));
import { POST } from '../route';
const session = { userId: 'self', organizationId: 'org', role: 'staff' };
// The supported version is read from the constant, never written as a literal:
// a fixture pinned to '1' starts 409-ing the moment the contract is bumped,
// which is what this file did when the action envelope moved it to 2.
const request = (version = String(MOBILE_API_VERSION)) =>
  new Request('https://example.com/api/mobile/chat/attachments', {
    method: 'POST',
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue(session);
  mocks.limit.mockResolvedValue(null);
  mocks.locked.mockResolvedValue(null);
  mocks.upload.mockResolvedValue(new Response('uploaded'));
});
it('rejects anonymous users before upload', async () => {
  mocks.session.mockResolvedValue(null);
  expect((await POST(request())).status).toBe(401);
  expect(mocks.upload).not.toHaveBeenCalled();
});
it('rejects incompatible clients before upload', async () => {
  expect((await POST(request('0'))).status).toBe(409);
  expect(mocks.upload).not.toHaveBeenCalled();
});
it('enforces rate limits and billing locks before upload', async () => {
  mocks.limit.mockResolvedValue(new Response(null, { status: 429 }));
  expect((await POST(request())).status).toBe(429);
  mocks.limit.mockResolvedValue(null);
  mocks.locked.mockResolvedValue(new Response(null, { status: 402 }));
  expect((await POST(request())).status).toBe(402);
  expect(mocks.upload).not.toHaveBeenCalled();
});
it('delegates the verified session to the shared attachment processor', async () => {
  const input = request();
  expect((await POST(input)).status).toBe(200);
  expect(mocks.upload).toHaveBeenCalledWith(input, session);
});
