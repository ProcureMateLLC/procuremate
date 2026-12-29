import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION, MOBILE_API_VERSION_HEADER } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  token: vi.fn(),
  getUser: vi.fn(),
  rpc: vi.fn(),
  limited: vi.fn(),
}));
vi.mock('@/lib/supabase/server', () => ({
  bearerToken: mocks.token,
  createClient: () => ({ auth: { getUser: mocks.getUser }, rpc: mocks.rpc }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.limited,
  rateLimiters: { standard: {} },
}));
import { GET, POST } from '../route';

function request(body: unknown = { action: 'request', confirmation: 'DELETE MY ACCOUNT' }) {
  return new Request('https://app.example.com/api/mobile/account-deletion', {
    method: 'POST',
    headers: { [MOBILE_API_VERSION_HEADER]: String(MOBILE_API_VERSION) },
    body: JSON.stringify(body),
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('ACCOUNT_DELETION_REQUESTS_ENABLED', 'true');
  mocks.token.mockResolvedValue('verified-token');
  mocks.getUser.mockResolvedValue({ data: { user: { id: 'self' } }, error: null });
  mocks.limited.mockResolvedValue(null);
  mocks.rpc.mockResolvedValue({
    data: { status: 'pending', requestedAt: '2026-09-05T12:00:00Z' },
    error: null,
  });
});
describe('self-service account deletion requests', () => {
  it('never accepts a target user or organization supplied in the body', async () => {
    const response = await POST(
      request({ action: 'request', confirmation: 'DELETE MY ACCOUNT', userId: 'someone-else' }),
    );
    expect(response.status).toBe(422);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('requires explicit confirmation', async () => {
    expect((await POST(request({ action: 'request' }))).status).toBe(422);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('uses the authenticated client and a no-target RPC for the request', async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(mocks.getUser).toHaveBeenCalledWith('verified-token');
    expect(mocks.rpc).toHaveBeenCalledWith('manage_own_account_deletion', {
      p_action: 'request',
      p_confirmation: 'DELETE MY ACCOUNT',
    });
    await expect(response.json()).resolves.toMatchObject({ data: { status: 'pending' } });
  });
  it('cancels only the caller request', async () => {
    await POST(request({ action: 'cancel' }));
    expect(mocks.rpc).toHaveBeenCalledWith('manage_own_account_deletion', {
      p_action: 'cancel',
      p_confirmation: '',
    });
  });
  it('rejects cookie-only and invalid auth before the database', async () => {
    mocks.token.mockResolvedValue(null);
    expect((await POST(request())).status).toBe(401);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('keeps all writes off until the release process is enabled', async () => {
    vi.stubEnv('ACCOUNT_DELETION_REQUESTS_ENABLED', 'false');
    expect((await POST(request())).status).toBe(503);
    await expect((await GET(request())).json()).resolves.toMatchObject({
      data: { enabled: false },
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('rejects incompatible clients and oversized streamed bodies', async () => {
    const wrong = request();
    wrong.headers.delete(MOBILE_API_VERSION_HEADER);
    expect((await POST(wrong)).status).toBe(409);
    expect(
      (await POST(request({ action: 'request', confirmation: 'x'.repeat(2048) }))).status,
    ).toBe(413);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('preserves a processing conflict rather than reporting cancelled', async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { message: 'conflict: deletion is already being processed' },
    });
    expect((await POST(request({ action: 'cancel' }))).status).toBe(409);
  });
});
