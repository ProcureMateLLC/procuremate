import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const { authenticateAgentMock, loggerErrorMock, checkRateLimitMock } = vi.hoisted(() => ({
  authenticateAgentMock: vi.fn(),
  loggerErrorMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
}));

vi.mock('@/lib/agent/auth', () => ({ authenticateAgent: authenticateAgentMock }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: checkRateLimitMock,
  getClientIp: () => '203.0.113.7',
  rateLimiters: { standard: { name: 'standard' } },
}));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: loggerErrorMock },
}));

import { GET } from '../route';

function makeRequest(query = '') {
  return new Request(`http://test/api/agent/update${query}`, {
    headers: { Authorization: 'Bearer helper-token' },
  }) as unknown as NextRequest;
}

beforeEach(() => {
  authenticateAgentMock.mockReset();
  authenticateAgentMock.mockResolvedValue({ agentId: 'agent-1', organizationId: 'org-1' });
  loggerErrorMock.mockReset();
  checkRateLimitMock.mockReset();
  checkRateLimitMock.mockResolvedValue(null);
});

// Installed standalone Helpers still poll this route. Their updater reads
// `{ ok: true, data: { available: false } }` as "up to date", so that exact body
// is the contract now that no standalone release is published.
const NO_RELEASE = { ok: true, data: { available: false } };

describe('GET /api/agent/update', () => {
  it.each([
    '',
    '?platform=windows&architecture=x64',
    '?platform=macos&architecture=arm64',
    '?platform=macos&architecture=x64',
  ])('answers a linked Helper with no release (%s)', async (query) => {
    const response = await GET(makeRequest(query));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(NO_RELEASE);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
  });

  it('answers an unlinked Helper with no release after the per-IP rate limit', async () => {
    authenticateAgentMock.mockResolvedValue(null);

    const response = await GET(makeRequest());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(NO_RELEASE);
    expect(checkRateLimitMock).toHaveBeenCalledWith(
      { name: 'standard' },
      'update-check:203.0.113.7',
    );
  });

  it('rate-limits unlinked checks per IP', async () => {
    authenticateAgentMock.mockResolvedValue(null);
    const { NextResponse } = await import('next/server');
    checkRateLimitMock.mockResolvedValue(
      NextResponse.json({ ok: false, error: { message: 'slow down' } }, { status: 429 }),
    );

    const response = await GET(makeRequest());

    expect(response.status).toBe(429);
  });

  it('keeps authentication storage failures retryable', async () => {
    authenticateAgentMock.mockRejectedValue(new Error('store offline'));

    const response = await GET(makeRequest());

    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe('auth_store_unavailable');
  });
});
