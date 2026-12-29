import { createHmac } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type * as SquareEvents from '@/lib/pos/square/events';
const m = vi.hoisted(() => ({ accept: vi.fn(), service: vi.fn(), env: vi.fn(), limit: vi.fn() }));
vi.mock('@/lib/env', () => ({ getEnv: m.env }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: m.service }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: m.limit,
  getClientIp: () => 'fixture',
  rateLimiters: { webhook: {} },
}));
vi.mock('@/lib/pos/square/events', async (importOriginal) => ({
  ...(await importOriginal<typeof SquareEvents>()),
  acceptSquareEvent: m.accept,
}));
import { POST } from '../route';
const url = 'https://fixed.example.test/api/pos/square/events',
  key = 'synthetic-signature-key';
const body = JSON.stringify({
  merchant_id: 'MERCHANT',
  event_id: 'EVENT',
  type: 'payment.updated',
  created_at: '2026-10-27T00:00:00Z',
  data: {
    id: 'PAYMENT',
    type: 'payment',
    object: { payment: { id: 'PAYMENT', location_id: 'LOC' } },
  },
});
const signature = (value: string) =>
  createHmac('sha256', key).update(url).update(value).digest('base64');
const request = (raw = body, sig = signature(raw)) =>
  new NextRequest('https://incoming-host.example/api/pos/square/events', {
    method: 'POST',
    headers: { 'x-square-hmacsha256-signature': sig },
    body: raw,
  });
beforeEach(() => {
  vi.resetAllMocks();
  m.env.mockReturnValue({
    SQUARE_ENVIRONMENT: 'sandbox',
    SQUARE_CLIENT_ID: 'APP',
    SQUARE_WEBHOOK_URL: url,
    SQUARE_WEBHOOK_SIGNATURE_KEY: key,
    SQUARE_SOURCE_ENABLED: 'true',
    SQUARE_CAPTURE_ENABLED: 'true',
  });
  m.limit.mockResolvedValue(null);
  m.accept.mockResolvedValue({ state: 'accepted', accepted: 1 });
  m.service.mockReturnValue({});
});
it('rejects forged signatures and altered raw bodies before any privileged access', async () => {
  expect((await POST(request(body, 'forged'))).status).toBe(401);
  expect((await POST(request(body + ' ', signature(body)))).status).toBe(401);
  expect(m.service).not.toHaveBeenCalled();
  expect(m.accept).not.toHaveBeenCalled();
});
it('uses the registered URL and only acknowledges successful durable acceptance', async () => {
  expect((await POST(request())).status).toBe(200);
  expect(m.accept).toHaveBeenCalledWith(
    {},
    { environment: 'sandbox', clientId: 'APP' },
    JSON.parse(body),
  );
  m.accept.mockRejectedValueOnce(Error('database unavailable'));
  expect((await POST(request())).status).toBe(503);
});
it('does not accept capture while disabled or parse malformed signed event data into work', async () => {
  m.env.mockReturnValueOnce({ ...m.env(), SQUARE_CAPTURE_ENABLED: 'false' });
  expect((await POST(request())).status).toBe(503);
  expect(m.accept).not.toHaveBeenCalled();
  expect((await POST(request('{}'))).status).toBe(422);
  expect(m.accept).not.toHaveBeenCalled();
});
