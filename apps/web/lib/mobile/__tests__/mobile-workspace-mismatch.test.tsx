import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MobileWorkspaceMismatch } from '@/app/mobile-continue/mobile-workspace-mismatch';

const signOut = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { signOut } }),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('MobileWorkspaceMismatch', () => {
  it('does not navigate when Supabase resolves a local sign-out error', async () => {
    signOut.mockResolvedValue({ error: new Error('session clear failed') });
    render(
      <MobileWorkspaceMismatch
        currentWorkspace="Wrong workspace"
        returnPath="/mobile-continue?token=signed"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Use another account' }));

    await waitFor(() =>
      expect(
        screen.getByRole('alert', {
          name: '',
        }),
      ).toHaveTextContent('browser session could not be cleared'),
    );
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
  });
});
