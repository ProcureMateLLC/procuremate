import { AuthRetryableFetchError, type Session } from '@supabase/supabase-js';

import { createAuthMutex } from '../../auth/auth-mutex';
import { createAuthorizedTransport, toAuthorizedSession } from '../authorized-transport';

const savedSession = {
  access_token: 'saved-access-token',
  user: { id: 'saved-user' },
} as Session;

it.each(['read', 'refresh'] as const)(
  'keeps a temporary session %s failure retryable and recovers without another sign-in',
  async (stage) => {
    const valid = { data: { session: savedSession }, error: null };
    const read = jest.fn().mockResolvedValue(valid);
    const refresh = jest.fn().mockResolvedValue(valid);
    (stage === 'read' ? read : refresh).mockResolvedValueOnce({
      data: { session: null },
      error: new AuthRetryableFetchError('Network temporarily unavailable', 0),
    });
    const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
    if (stage === 'refresh') fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    fetch.mockResolvedValue(new Response('{}', { status: 200 }));
    const transport = createAuthorizedTransport({
      apiBaseUrl: 'https://api.example.com',
      authStorageMutation: createAuthMutex(),
      createRequestId: () => 'request-id',
      fetch,
      isOnline: () => true,
      readAuthorizedSession: async () => toAuthorizedSession(await read()),
      refreshAuthorizedSession: async () => toAuthorizedSession(await refresh()),
    });

    // Nothing reached ProcureMate with a usable session: a read failure sends
    // nothing, and a refresh failure follows a 401 the server answered before
    // doing anything — so an order checkout can say "nothing was sent".
    await expect(transport.request('/api/mobile/bootstrap')).rejects.toEqual({
      kind: 'offline',
      message: 'You appear to be offline',
      notSent: true,
    });
    expect(fetch).toHaveBeenCalledTimes(stage === 'read' ? 0 : 1);
    const retry = await transport.request('/api/mobile/bootstrap');
    expect(retry.response.status).toBe(200);
    retry.dispose();
  },
);

it('returns no authorized identity only when the session read succeeds without one', () => {
  expect(toAuthorizedSession({ data: { session: null }, error: null })).toBeNull();
  expect(toAuthorizedSession({ data: { session: savedSession }, error: null })).toEqual({
    accessToken: 'saved-access-token',
    userId: 'saved-user',
  });
});
