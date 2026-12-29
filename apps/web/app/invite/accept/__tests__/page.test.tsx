import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AuthRetryableFetchError, AuthSessionMissingError } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_UNAVAILABLE_MESSAGE } from '@/lib/auth/session-unavailable';
import InviteAcceptPage from '../page';

const { getUser, fetchMock, push } = vi.hoisted(() => ({
  getUser: vi.fn(),
  fetchMock: vi.fn(),
  push: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams('token=invite-one'),
}));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { getUser } }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(() =>
    Promise.resolve(
      Response.json({
        ok: true,
        data: {
          found: true,
          email: 'one@example.test',
          organizationName: 'One',
          status: 'pending',
        },
      }),
    ),
  );
  getUser.mockResolvedValue({ data: { user: { id: 'user-one' } }, error: null });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('invitation session recovery', () => {
  it('offers retry instead of sign-in after a temporary check failure, then restores the join action', async () => {
    getUser.mockResolvedValueOnce({
      data: { user: null },
      error: new AuthRetryableFetchError('Unavailable', 503),
    });
    render(<InviteAcceptPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent(SESSION_UNAVAILABLE_MESSAGE);
    expect(screen.queryByText('Sign in to accept')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept & join One' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('button', { name: 'Accept & join One' })).toBeEnabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(getUser).toHaveBeenCalledTimes(2);
    expect(push).not.toHaveBeenCalled();
    for (const [url] of fetchMock.mock.calls) expect(url).toBe('/api/invite/info?token=invite-one');
  });

  it('keeps a failed invitation lookup retryable instead of reporting an invalid invitation', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ok: false }, { status: 503 }));
    render(<InviteAcceptPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your invitation');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(screen.queryByText('This invitation can no longer be used.')).not.toBeInTheDocument();
    expect(getUser).not.toHaveBeenCalled();
  });

  it('still offers sign-in when the session is confirmed missing', async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: new AuthSessionMissingError() });
    render(<InviteAcceptPage />);
    expect(await screen.findByText('Sign in to accept')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps a confirmed missing invitation invalid', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true, data: { found: false } }));
    render(<InviteAcceptPage />);
    await waitFor(() =>
      expect(screen.getByText('This invitation can no longer be used.')).toBeVisible(),
    );
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });
});
