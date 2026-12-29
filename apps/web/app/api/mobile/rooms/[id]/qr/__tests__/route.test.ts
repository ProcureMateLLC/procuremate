import type { NextRequest } from 'next/server';
import type * as RoomQrModule from '@/lib/room-qr/manage';
import { beforeEach, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  checkRateLimit: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  loadRoomQr: vi.fn(),
  ensureRoomQr: vi.fn(),
  changeRoomQr: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/env', () => ({
  getEnv: () => ({ NEXT_PUBLIC_APP_URL: 'https://www.procuremateai.com/' }),
}));
vi.mock('@/lib/room-qr/manage', async (importOriginal) => ({
  ...(await importOriginal<typeof RoomQrModule>()),
  loadRoomQr: mocks.loadRoomQr,
  ensureRoomQr: mocks.ensureRoomQr,
  changeRoomQr: mocks.changeRoomQr,
}));

import { RoomQrError } from '@/lib/room-qr/manage';
import { GET, PATCH, POST } from '../route';

const room = {
  id: '44444444-4444-4444-8444-444444444444',
  name: 'Supply',
  qr_token: 'a'.repeat(32),
  qr_enabled: true,
  updated_at: '2026-09-03T12:00:00Z',
};
const context = { params: Promise.resolve({ id: room.id }) };
const command = { action: 'regenerate', expectedRevision: 'a'.repeat(64) };
function request(
  method = 'GET',
  body?: unknown,
  version = String(MOBILE_API_VERSION),
): NextRequest {
  return new Request(`https://www.procuremateai.com/api/mobile/rooms/${room.id}/qr`, {
    method,
    headers: { 'X-ProcureMate-Mobile-Version': version, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'manager',
  });
  mocks.createClient.mockResolvedValue('session-client');
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.loadRoomQr.mockResolvedValue(room);
  mocks.ensureRoomQr.mockResolvedValue(room);
  mocks.changeRoomQr.mockResolvedValue(room);
});

it('reads a QR without creating or billing-guarding it', async () => {
  const response = await GET(request(), context);
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  expect(body).toMatchObject({
    ok: true,
    data: {
      roomId: room.id,
      url: `https://www.procuremateai.com/r/${room.qr_token}`,
      enabled: true,
    },
  });
  expect(body).toHaveProperty(
    'data.imageUri',
    expect.stringMatching(/^data:image\/svg\+xml;base64,/),
  );
  expect(mocks.loadRoomQr).toHaveBeenCalledWith('session-client', 'org-1', room.id);
  expect(mocks.ensureRoomQr).not.toHaveBeenCalled();
  expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();
});

it('uses the shared create and conditional-update commands under the session org', async () => {
  expect((await POST(request('POST', {}), context)).status).toBe(200);
  expect(mocks.ensureRoomQr).toHaveBeenCalledWith(
    'session-client',
    expect.objectContaining({ organizationId: 'org-1', role: 'manager' }),
    room.id,
  );
  expect((await PATCH(request('PATCH', command), context)).status).toBe(200);
  expect(mocks.changeRoomQr).toHaveBeenCalledWith(
    'session-client',
    expect.objectContaining({ organizationId: 'org-1', role: 'manager' }),
    room.id,
    command,
  );
});

it.each([GET, POST, PATCH])('refuses staff before creating a client', async (handler) => {
  mocks.getSession.mockResolvedValue({ userId: 'staff', organizationId: 'org-1', role: 'staff' });
  expect((await handler(request(), context)).status).toBe(403);
  expect(mocks.createClient).not.toHaveBeenCalled();
});

it('checks authentication, version and rate limits before work', async () => {
  mocks.getSession.mockResolvedValueOnce(null);
  expect((await GET(request(), context)).status).toBe(401);
  expect((await GET(request('GET', undefined, '0'), context)).status).toBe(409);
  expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
  expect((await GET(request(), context)).status).toBe(429);
  expect(mocks.createClient).not.toHaveBeenCalled();
});

it('blocks writes in a locked workspace without blocking the read', async () => {
  mocks.requireUnlockedWorkspace.mockResolvedValue(new Response(null, { status: 402 }));
  expect((await POST(request('POST', {}), context)).status).toBe(402);
  expect((await PATCH(request('PATCH', command), context)).status).toBe(402);
  expect(mocks.createClient).not.toHaveBeenCalled();
  expect((await GET(request(), context)).status).toBe(200);
});

it('requires a valid room and observed revision, and rejects unexpected fields', async () => {
  expect((await GET(request(), { params: Promise.resolve({ id: 'invalid' }) })).status).toBe(422);
  for (const body of [
    { action: 'regenerate' },
    { ...command, action: 'remove' },
    { ...command, organizationId: 'other' },
  ]) {
    expect((await PATCH(request('PATCH', body), context)).status).toBe(422);
  }
  expect(mocks.createClient).not.toHaveBeenCalled();
});

it.each([404, 409, 422] as const)(
  'preserves the shared %s error for missing, stale or reserved rooms',
  async (status) => {
    mocks.changeRoomQr.mockRejectedValue(
      new RoomQrError('Refresh this room', status, 'room_qr_changed'),
    );
    const response = await PATCH(request('PATCH', command), context);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'room_qr_changed' } });
  },
);
