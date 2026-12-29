import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({
  auth: vi.fn(),
  limit: vi.fn(),
  gmail: vi.fn(),
  clover: vi.fn(),
  square: vi.fn(),
  squareDue: vi.fn(),
  squareRun: vi.fn(),
  gmailDue: vi.fn(),
  cloverDue: vi.fn(),
  gmailRun: vi.fn(),
  cloverRun: vi.fn(),
}));
vi.mock('@/lib/api/cron-auth', () => ({ requireCronSecret: m.auth }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: m.limit,
  getClientIp: () => 'fixture',
  rateLimiters: { webhook: {} },
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({}) }));
vi.mock('@/lib/mailbox/gmail/config', () => ({
  gmailCaptureAvailable: m.gmail,
  gmailConfig: () => ({}),
}));
vi.mock('@/lib/pos/clover/config', () => ({
  cloverCaptureAvailable: m.clover,
  cloverConfig: () => ({}),
}));
vi.mock('@/lib/pos/square/config', () => ({
  squareCaptureAvailable: m.square,
  squareConfig: () => ({}),
}));
vi.mock('@/lib/pos/square/sync-store', () => ({
  dueSquareSources: m.squareDue,
  runSquareSource: m.squareRun,
}));
vi.mock('@/lib/mailbox/gmail/sync-store', () => ({
  dueGmailSources: m.gmailDue,
  runGmailSource: m.gmailRun,
}));
vi.mock('@/lib/pos/clover/sync-store', () => ({
  dueCloverSources: m.cloverDue,
  runCloverSource: m.cloverRun,
}));
import { GET } from '../route';
const req = () => new NextRequest('http://localhost/api/cron/source-sync');
beforeEach(() => {
  vi.resetAllMocks();
  m.auth.mockReturnValue(null);
  m.limit.mockResolvedValue(null);
  m.gmail.mockReturnValue(true);
  m.clover.mockReturnValue(true);
  m.square.mockReturnValue(true);
  m.squareDue.mockResolvedValue(['square-one', 'square-two']);
  m.squareRun.mockResolvedValue({ state: 'accepted' });
  m.gmailDue.mockResolvedValue(['gmail-one', 'gmail-two']);
  m.cloverDue.mockResolvedValue(['clover-one', 'clover-two']);
  m.gmailRun.mockResolvedValue({ state: 'captured' });
  m.cloverRun.mockResolvedValue({ state: 'accepted' });
});
it('dispatches at most one bounded run per enabled provider', async () => {
  const response = await GET(req());
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ data: { processed: 3 } });
  expect(m.squareRun).toHaveBeenCalledTimes(1);
  expect(m.gmailRun).toHaveBeenCalledTimes(1);
  expect(m.cloverRun).toHaveBeenCalledTimes(1);
});
it('allows the other provider to finish while returning a truthful failure', async () => {
  m.cloverRun.mockRejectedValue(Error('synthetic failure'));
  const response = await GET(req());
  expect(response.status).toBe(503);
  expect(m.gmailRun).toHaveBeenCalledTimes(1);
});
it('does no provider work without cron authorization or an enabled runtime', async () => {
  m.auth.mockReturnValueOnce(new Response(null, { status: 401 }));
  expect((await GET(req())).status).toBe(401);
  expect(m.gmailDue).not.toHaveBeenCalled();
  m.gmail.mockReturnValue(false);
  m.clover.mockReturnValue(false);
  m.square.mockReturnValue(false);
  expect(await (await GET(req())).json()).toMatchObject({
    data: { state: 'inactive', processed: 0 },
  });
  expect(m.cloverDue).not.toHaveBeenCalled();
});
