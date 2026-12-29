import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const { authenticateAgentMock, checkRateLimitMock, getEnvMock } = vi.hoisted(() => ({
  authenticateAgentMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  getEnvMock: vi.fn(),
}));

vi.mock('@/lib/agent/auth', () => ({ authenticateAgent: authenticateAgentMock }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: { name: 'standard' } },
  checkRateLimit: checkRateLimitMock,
}));
vi.mock('@/lib/env', () => ({ getEnv: getEnvMock }));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { GET } from '../route';
import manifest from '../../../../../../../fixtures/contracts/agent-models-manifest.json';

const CONFIGURED = {
  CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: 'org-1',
  GEMINI_API_KEY: 'AQ.test-key-1234567890',
  GEMINI_PRICE_INPUT_MICROS_PER_MTOK: 300_000,
  GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: 2_500_000,
};

function request(version: string | null = '5'): NextRequest {
  return new Request('http://test/api/agent/models', {
    headers: version ? { 'X-ProcureMate-Model-Manifest': version } : {},
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  authenticateAgentMock.mockResolvedValue({ agentId: 'ag-1', organizationId: 'org-1' });
  checkRateLimitMock.mockResolvedValue(null);
  getEnvMock.mockReturnValue(CONFIGURED);
});

describe('GET /api/agent/models — bundled palms and hosted recognition', () => {
  it('gives a v5 helper the complete cloud manifest without any local model download', async () => {
    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(manifest);
    expect(checkRateLimitMock).toHaveBeenCalledWith({ name: 'standard' }, 'ag-1');
  });

  // v1–v4 require local roles and cannot safely interpret a zero-role manifest.
  it.each([null, '1', '2', '3', '4', '6', 'invalid'])(
    'asks manifest version %s to update instead of delivering retired model artifacts',
    async (version) => {
      const response = await GET(request(version));
      const body = (await response.json()) as { error: { message: string } };

      expect(response.status).toBe(426);
      expect(body).toMatchObject({
        ok: false,
        error: { code: 'helper_update_required' },
      });
      expect(body.error.message).toMatch(/update ProcureMate Desktop/i);
      expect(getEnvMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    'GEMINI_API_KEY',
    'GEMINI_PRICE_INPUT_MICROS_PER_MTOK',
    'GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK',
  ])('returns service unavailable when %s is missing', async (key) => {
    getEnvMock.mockReturnValue({ ...CONFIGURED, [key]: undefined });

    const response = await GET(request());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      ok: false,
      error: {
        code: 'recognition_not_configured',
        message: 'Cloud camera recognition is not configured.',
      },
    });
  });

  it('fails closed when the facility has not authorized this workspace', async () => {
    getEnvMock.mockReturnValue({ ...CONFIGURED, CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: 'other-org' });
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      ok: false,
      error: {
        code: 'recognition_not_configured',
        message: 'Camera clip reading is not switched on for this workspace yet.',
      },
    });
  });

  it.each([
    [0, 0],
    [0, 2_500_000],
    [300_000, 0],
  ])('refuses a manifest when configured prices are %s/%s', async (input, output) => {
    getEnvMock.mockReturnValue({
      ...CONFIGURED,
      GEMINI_PRICE_INPUT_MICROS_PER_MTOK: input,
      GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: output,
    });
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: 'recognition_not_configured' },
    });
  });

  it('authenticates before publishing configuration or requesting a helper update', async () => {
    authenticateAgentMock.mockResolvedValue(null);

    const response = await GET(request('4'));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      ok: false,
      error: { message: 'Unauthorized', code: 'unauthorized' },
    });
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(getEnvMock).not.toHaveBeenCalled();
  });

  it('reports authentication outages as unavailable rather than an invalid token', async () => {
    authenticateAgentMock.mockRejectedValue(new Error('lookup unavailable'));

    const response = await GET(request());

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'agent_auth_unavailable' } });
    expect(getEnvMock).not.toHaveBeenCalled();
  });

  it('honors the authenticated helper rate limit before reading configuration', async () => {
    const limited = new Response('limited', { status: 429 });
    checkRateLimitMock.mockResolvedValue(limited);

    expect(await GET(request())).toBe(limited);
    expect(getEnvMock).not.toHaveBeenCalled();
  });
});
