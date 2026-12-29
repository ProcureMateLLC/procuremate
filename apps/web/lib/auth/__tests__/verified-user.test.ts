import { describe, expect, it, vi } from 'vitest';
import {
  AuthApiError,
  AuthRetryableFetchError,
  AuthSessionMissingError,
  AuthUnknownError,
  type SupabaseClient,
} from '@supabase/supabase-js';
import { readVerifiedUser } from '../verified-user';
import { SessionUnavailableError } from '../session-unavailable';

function clientWithError(error: unknown) {
  const getUser = vi.fn().mockResolvedValue({ data: { user: null }, error });
  const client = { auth: { getUser } } as unknown as Pick<SupabaseClient, 'auth'>;
  return { client, getUser };
}

describe('verified-user failures', () => {
  it.each([
    new AuthRetryableFetchError('fetch failed', 0),
    new AuthRetryableFetchError('Service unavailable', 503),
    new AuthApiError('Too many requests', 429, 'over_request_rate_limit'),
    new AuthUnknownError('Malformed response', new SyntaxError('Invalid JSON')),
  ])('keeps %s distinct from a signed-out user without retrying', async (error) => {
    const { client, getUser } = clientWithError(error);
    await expect(readVerifiedUser(client)).rejects.toBeInstanceOf(SessionUnavailableError);
    expect(getUser).toHaveBeenCalledTimes(1);
  });

  it.each([
    new AuthSessionMissingError(),
    new AuthApiError('Invalid JWT', 401, 'bad_jwt'),
    new AuthApiError('Invalid refresh token', 400, 'refresh_token_not_found'),
    new AuthApiError('User banned', 403, 'user_banned'),
  ])('keeps a confirmed missing or revoked session signed out: %s', async (error) => {
    await expect(readVerifiedUser(clientWithError(error).client)).resolves.toBeNull();
  });

  it('classifies a thrown transport failure without trusting stored identity', async () => {
    const { client, getUser } = clientWithError(null);
    getUser.mockRejectedValue(new TypeError('fetch failed'));
    await expect(readVerifiedUser(client)).rejects.toBeInstanceOf(SessionUnavailableError);
  });
});
