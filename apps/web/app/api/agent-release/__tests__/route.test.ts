import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getSessionMock } = vi.hoisted(() => ({ getSessionMock: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: getSessionMock }));

import { GET } from '../route';

const OWNER_SESSION = { userId: 'owner-1', organizationId: 'org-1', role: 'owner' };

beforeEach(() => {
  getSessionMock.mockReset();
  getSessionMock.mockResolvedValue(OWNER_SESSION);
});

describe('GET /api/agent-release', () => {
  it('rejects unauthenticated callers', async () => {
    getSessionMock.mockResolvedValue(null);

    const response = await GET();

    expect(response.status).toBe(401);
  });

  it('rejects staff', async () => {
    getSessionMock.mockResolvedValue({ ...OWNER_SESSION, role: 'staff' });

    const response = await GET();
    const body = (await response.json()) as { error: { code: string } };

    expect(response.status).toBe(403);
    expect(body.error.code).toBe('forbidden');
  });

  // Desktop is the only supported install, so no standalone release is offered.
  it.each(['owner', 'manager'])('tells %s no standalone release exists', async (role) => {
    getSessionMock.mockResolvedValue({ ...OWNER_SESSION, role });

    const response = await GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: { available: false } });
  });
});
