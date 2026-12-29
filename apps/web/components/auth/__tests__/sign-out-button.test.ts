import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signOutCurrentDevice } from '../sign-out-button';

const { signOut, resetAnalytics } = vi.hoisted(() => ({
  signOut: vi.fn(),
  resetAnalytics: vi.fn(),
}));

vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth: { signOut } }) }));
vi.mock('@/lib/analytics/track', () => ({ resetAnalytics }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('window', { location: { href: '/dashboard' } });
});

afterEach(() => vi.unstubAllGlobals());

describe('device sign-out', () => {
  it('leaves the other devices signed in and clears the local identity on success', async () => {
    signOut.mockResolvedValue({ error: null });

    await signOutCurrentDevice();

    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(resetAnalytics).toHaveBeenCalledOnce();
    expect(window.location.href).toBe('/');
  });

  it.each(['returned', 'thrown'])(
    'does not pretend a %s sign-out failure succeeded',
    async (kind) => {
      const error = new Error('Network unavailable');
      if (kind === 'returned') signOut.mockResolvedValue({ error });
      else signOut.mockRejectedValue(error);

      await expect(signOutCurrentDevice()).rejects.toThrow('Network unavailable');

      expect(resetAnalytics).not.toHaveBeenCalled();
      expect(window.location.href).toBe('/dashboard');
    },
  );
});
