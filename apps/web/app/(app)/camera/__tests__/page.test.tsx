import { beforeEach, describe, expect, it, vi } from 'vitest';

const { requireSessionMock, redirectMock } = vi.hoisted(() => ({
  requireSessionMock: vi.fn(),
  redirectMock: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ requireSession: requireSessionMock }));
vi.mock('next/navigation', () => ({ redirect: redirectMock }));

import CameraPage from '../page';

beforeEach(() => {
  vi.clearAllMocks();
  requireSessionMock.mockResolvedValue({ organizationId: 'org-1', role: 'owner' });
  redirectMock.mockImplementation(() => {
    throw new Error('NEXT_REDIRECT');
  });
});

describe('legacy Cameras entry', () => {
  it('authenticates before redirecting to Camera settings', async () => {
    await expect(CameraPage()).rejects.toThrow('NEXT_REDIRECT');

    expect(requireSessionMock).toHaveBeenCalledOnce();
    expect(redirectMock).toHaveBeenCalledWith('/settings/cameras');
    expect(requireSessionMock.mock.invocationCallOrder[0]).toBeLessThan(
      redirectMock.mock.invocationCallOrder[0]!,
    );
  });

  it('keeps the session refusal before any redirect', async () => {
    requireSessionMock.mockRejectedValue(new Error('Sign in required'));

    await expect(CameraPage()).rejects.toThrow('Sign in required');

    expect(redirectMock).not.toHaveBeenCalled();
  });
});
