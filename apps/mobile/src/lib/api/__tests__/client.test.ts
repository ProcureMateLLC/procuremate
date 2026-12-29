import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import { z } from 'zod';
import type { fetch as expoFetch } from 'expo/fetch';

import { createAuthMutex } from '../../auth/auth-mutex';
import type { AuthorizedFetch } from '../authorized-transport';
import { createApiClient, parseApiErrorResponse } from '../client';

const payloadSchema = z.object({ value: z.string() });
type ExpoFetchIsAuthorizedFetch = typeof expoFetch extends AuthorizedFetch ? true : false;

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
    status,
  });
}

function session(accessToken: string, userId = 'user-a') {
  return { accessToken, userId } as const;
}

function clientWith(
  fetch: jest.MockedFunction<typeof globalThis.fetch>,
  overrides: Partial<Parameters<typeof createApiClient>[0]> = {},
) {
  return createApiClient({
    apiBaseUrl: 'https://api.example.com',
    authStorageMutation: createAuthMutex(),
    createRequestId: () => '11111111-1111-4111-8111-111111111111',
    fetch,
    isOnline: () => true,
    readAuthorizedSession: () => Promise.resolve(session('access-token')),
    refreshAuthorizedSession: () => Promise.resolve(session('refreshed-token')),
    ...overrides,
  });
}

it('keeps the authorized fetch contract compatible with Expo streaming responses', () => {
  const isCompatible: ExpoFetchIsAuthorizedFetch = true;

  expect(isCompatible).toBe(true);
});

it('passes success headers after strict parsing, keeping the body unchanged', async () => {
  const fetch = jest.fn().mockResolvedValue(
    new Response(JSON.stringify({ ok: true, data: { value: 'ready' } }), {
      headers: { 'X-ProcureMate-Search-Status': 'partial' },
    }),
  );
  const onResponseHeaders = jest.fn();
  await expect(
    clientWith(fetch).request('/api/buy/product-search', payloadSchema, { onResponseHeaders }),
  ).resolves.toEqual({ value: 'ready' });
  expect(onResponseHeaders.mock.calls[0]?.[0].get('X-ProcureMate-Search-Status')).toBe('partial');
});

it.each([
  [200, { ok: true, data: { unexpected: 'bad' } }],
  [503, { ok: false, error: { code: 'provider_unavailable', message: 'Please try again.' } }],
])(
  'does not expose success metadata for a failed or invalid envelope (%s)',
  async (status, body) => {
    const fetch = jest.fn().mockResolvedValue(response(body, status));
    const onResponseHeaders = jest.fn();
    await expect(
      clientWith(fetch).request('/api/buy/product-search', payloadSchema, { onResponseHeaders }),
    ).rejects.toBeDefined();
    expect(onResponseHeaders).not.toHaveBeenCalled();
  },
);

it('maps a standard forbidden envelope to the typed problem', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch.mockResolvedValue(
    response(
      { ok: false, error: { message: 'You cannot use this workspace', code: 'forbidden' } },
      403,
    ),
  );
  const client = clientWith(fetch);

  await expect(client.get('/api/mobile/bootstrap', payloadSchema)).rejects.toMatchObject({
    kind: 'forbidden',
    message: 'You cannot use this workspace',
    status: 403,
  });
});

// The code rides along on a refusal so screens can tell a feature that is not
// switched on (restock_unavailable → coming-soon) from a real "you cannot".
it('preserves the error code on a forbidden problem', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch.mockResolvedValue(
    response(
      { ok: false, error: { message: 'Restock is coming soon.', code: 'restock_unavailable' } },
      403,
    ),
  );

  await expect(clientWith(fetch).get('/api/mobile/actions', payloadSchema)).rejects.toMatchObject({
    kind: 'forbidden',
    code: 'restock_unavailable',
    status: 403,
  });
});

// A 409 is not one thing: `already_reviewed` means someone else settled the
// record (done, not failed), while a bare `conflict` is an RPC refusing the
// decision itself. The code has to survive so a screen can tell them apart.
it('preserves the error code on a conflict problem', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch.mockResolvedValue(
    response(
      { ok: false, error: { message: 'Removal exceeds quantity on hand', code: 'conflict' } },
      409,
    ),
  );

  await expect(clientWith(fetch).get('/api/mobile/review', payloadSchema)).rejects.toMatchObject({
    kind: 'conflict',
    code: 'conflict',
    message: 'Removal exceeds quantity on hand',
    status: 409,
  });
});

it('maps a billing lock to a non-retryable workspace problem', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch.mockResolvedValue(
    response(
      { ok: false, error: { message: 'Reactivate billing to continue', code: 'billing_locked' } },
      402,
    ),
  );

  await expect(clientWith(fetch).get('/api/mobile/bootstrap', payloadSchema)).rejects.toEqual({
    kind: 'locked',
    message: 'Reactivate billing to continue',
    status: 402,
  });
});

it('shares typed non-OK envelope parsing with streaming transports', async () => {
  await expect(
    parseApiErrorResponse(
      response(
        { ok: false, error: { message: 'Wait before trying again', code: 'rate_limited' } },
        429,
      ),
    ),
  ).rejects.toEqual({ kind: 'rate_limited', message: 'Wait before trying again', status: 429 });
});

it('attaches the bearer, version, request id, and JSON headers', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch.mockResolvedValue(response({ ok: true, data: { value: 'ready' } }));

  await clientWith(fetch).get('/api/mobile/bootstrap', payloadSchema);

  const request = fetch.mock.calls[0];
  expect(request?.[0]).toBe('https://api.example.com/api/mobile/bootstrap');
  const headers = new Headers(request?.[1]?.headers);
  expect(headers.get('Authorization')).toBe('Bearer access-token');
  expect(headers.get('Content-Type')).toBe('application/json');
  expect(headers.get('X-ProcureMate-Mobile-Version')).toBe(String(MOBILE_API_VERSION));
  expect(headers.get('x-request-id')).toBe('11111111-1111-4111-8111-111111111111');
  expect(headers.get('x-client-request-id')).toBeNull();
});

it('refreshes once after 401 and preserves the mutation idempotency key', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch
    .mockResolvedValueOnce(
      response({ ok: false, error: { message: 'Unauthorized', code: 'unauthorized' } }, 401),
    )
    .mockResolvedValueOnce(response({ ok: true, data: { value: 'saved' } }));
  const refreshAuthorizedSession = jest.fn().mockResolvedValue(session('refreshed-token'));

  await expect(
    clientWith(fetch, { refreshAuthorizedSession }).post(
      '/api/mobile/save',
      { name: 'Gloves' },
      payloadSchema,
      'stable-operation-1',
    ),
  ).resolves.toEqual({ value: 'saved' });

  expect(refreshAuthorizedSession).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  const firstHeaders = new Headers(fetch.mock.calls[0]?.[1]?.headers);
  const secondHeaders = new Headers(fetch.mock.calls[1]?.[1]?.headers);
  expect(firstHeaders.get('x-client-request-id')).toBe('stable-operation-1');
  expect(secondHeaders.get('x-client-request-id')).toBe('stable-operation-1');
  expect(secondHeaders.get('Authorization')).toBe('Bearer refreshed-token');
});

it('never replays an in-flight request under a replacement account', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch
    .mockResolvedValueOnce(
      response({ ok: false, error: { message: 'Unauthorized', code: 'unauthorized' } }, 401),
    )
    .mockResolvedValueOnce(response({ ok: true, data: { value: 'wrong-account-write' } }));

  await expect(
    clientWith(fetch, {
      readAuthorizedSession: () => Promise.resolve(session('user-a-token', 'user-a')),
      refreshAuthorizedSession: () => Promise.resolve(session('user-b-token', 'user-b')),
    }).post('/api/chat/threads', { title: 'User A private title' }, payloadSchema),
  ).rejects.toMatchObject({ kind: 'unauthorized', status: 401 });

  expect(fetch).toHaveBeenCalledTimes(1);
});

it('refreshes at most once when the replacement token is also rejected', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch.mockResolvedValue(
    response({ ok: false, error: { message: 'Unauthorized', code: 'unauthorized' } }, 401),
  );
  const refreshAuthorizedSession = jest.fn().mockResolvedValue(session('refreshed-token'));

  await expect(
    clientWith(fetch, { refreshAuthorizedSession }).get('/api/mobile/bootstrap', payloadSchema),
  ).rejects.toMatchObject({ kind: 'unauthorized', status: 401 });

  expect(refreshAuthorizedSession).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('does not automatically retry a failed mutation for non-auth errors', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch.mockResolvedValue(
    response({ ok: false, error: { message: 'Server failed', code: 'internal' } }, 500),
  );

  await expect(
    clientWith(fetch).post('/api/mobile/save', { name: 'Gloves' }, payloadSchema),
  ).rejects.toMatchObject({ kind: 'server', status: 500 });
  expect(fetch).toHaveBeenCalledTimes(1);
});

// A 5xx is not one thing either: 503 `not_configured` is a refusal made before
// anything reached a store, while 502 `provider_error` means an order may have
// gone through. Checkout can only tell them apart if the code survives.
it.each([
  [503, 'not_configured'],
  [503, 'rate_limit_unavailable'],
  [502, 'provider_error'],
])('preserves the error code on a %i server problem (%s)', async (status, code) => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch.mockResolvedValue(response({ ok: false, error: { message: 'Not now', code } }, status));

  await expect(
    clientWith(fetch).post('/api/mobile/ordering/orders', {}, payloadSchema),
  ).rejects.toEqual({ kind: 'server', status, message: 'Not now', code });
});

it('leaves the code off a server problem whose envelope has none', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch.mockResolvedValue(response({ ok: false, error: { message: 'Server failed' } }, 500));

  const problem: unknown = await clientWith(fetch)
    .get('/api/mobile/bootstrap', payloadSchema)
    .catch((error: unknown) => error);

  expect(problem).toMatchObject({ kind: 'server', status: 500, message: 'Server failed' });
  expect(problem).not.toHaveProperty('code');
});

it('rejects malformed successful data as an incompatible contract', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch.mockResolvedValue(response({ ok: true, data: { value: 12 } }));

  await expect(clientWith(fetch).get('/api/mobile/bootstrap', payloadSchema)).rejects.toMatchObject(
    { kind: 'incompatible', status: 200 },
  );
});

it('rejects extra successful-envelope fields as an incompatible contract', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch.mockResolvedValue(
    response({ ok: true, data: { value: 'ready' }, unexpected: 'contract drift' }),
  );

  await expect(clientWith(fetch).get('/api/mobile/bootstrap', payloadSchema)).rejects.toMatchObject(
    { kind: 'incompatible', status: 200 },
  );
});

it('maps a 404 envelope to a typed not-found problem', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch.mockResolvedValue(
    response({ ok: false, error: { message: 'Item not found', code: 'not_found' } }, 404),
  );

  await expect(
    clientWith(fetch).get('/api/mobile/inventory/missing', payloadSchema),
  ).rejects.toEqual({ kind: 'not_found', status: 404, message: 'Item not found' });
});

it('fails offline before reading a token or starting a request', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  const readAuthorizedSession = jest.fn().mockResolvedValue(session('access-token'));

  await expect(
    clientWith(fetch, { readAuthorizedSession, isOnline: () => false }).get(
      '/api/mobile/bootstrap',
      payloadSchema,
    ),
  ).rejects.toEqual({ kind: 'offline', message: 'You appear to be offline', notSent: true });
  expect(readAuthorizedSession).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('distinguishes a request timeout from an offline fetch failure', async () => {
  const fetch = jest.fn(
    () =>
      new Promise<Response>((_resolve, reject) => {
        setTimeout(() => reject(new Error('socket closed')), 10);
      }),
  ) as unknown as jest.MockedFunction<typeof globalThis.fetch>;

  await expect(
    clientWith(fetch).request('/api/mobile/bootstrap', payloadSchema, { timeoutMs: 1 }),
  ).rejects.toMatchObject({ kind: 'timeout' });
});

it('preserves caller cancellation as a typed AbortError', async () => {
  const controller = new AbortController();
  const fetch = jest.fn(
    (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), {
          once: true,
        });
      }),
  ) as jest.MockedFunction<typeof globalThis.fetch>;
  const pending = clientWith(fetch).request('/api/mobile/bootstrap', payloadSchema, {
    signal: controller.signal,
  });

  controller.abort();

  await expect(pending).rejects.toMatchObject({ kind: 'aborted', name: 'AbortError' });
});

it('keeps the first caller-abort reason when timeout fires before fetch rejects', async () => {
  const controller = new AbortController();
  const fetch = delayedAbortRejectionFetch(20);
  const pending = clientWith(fetch).request('/api/mobile/bootstrap', payloadSchema, {
    signal: controller.signal,
    timeoutMs: 5,
  });

  controller.abort();

  await expect(pending).rejects.toMatchObject({ kind: 'aborted', name: 'AbortError' });
});

it('keeps the first timeout reason when caller aborts before fetch rejects', async () => {
  const controller = new AbortController();
  const fetch = delayedAbortRejectionFetch(20);
  const pending = clientWith(fetch).request('/api/mobile/bootstrap', payloadSchema, {
    signal: controller.signal,
    timeoutMs: 1,
  });

  setTimeout(() => controller.abort(), 5);

  await expect(pending).rejects.toMatchObject({ kind: 'timeout' });
});

it.each([['timeout', undefined] as const, ['caller', new AbortController()] as const])(
  'keeps %s cancellation active while the JSON response body is parsing',
  async (kind, caller) => {
    let requestSignal: AbortSignal | undefined;
    const fetch = jest.fn((_input, init) => {
      requestSignal = init?.signal ?? undefined;
      const responseWithDelayedBody = response({ ok: true, data: { value: 'late' } });
      jest.spyOn(responseWithDelayedBody, 'json').mockImplementation(
        () =>
          new Promise<never>((_resolve, reject) => {
            requestSignal?.addEventListener('abort', () => reject(new Error('body cancelled')), {
              once: true,
            });
          }),
      );
      return Promise.resolve(responseWithDelayedBody);
    }) as jest.MockedFunction<typeof globalThis.fetch>;
    const pending = clientWith(fetch).request('/api/mobile/bootstrap', payloadSchema, {
      signal: caller?.signal,
      timeoutMs: 5,
    });

    if (caller !== undefined) setTimeout(() => caller.abort(), 1);

    await expect(pending).rejects.toMatchObject(
      kind === 'timeout' ? { kind: 'timeout' } : { kind: 'aborted', name: 'AbortError' },
    );
  },
);

it('removes the caller listener after JSON parsing completes', async () => {
  const controller = new AbortController();
  const remove = jest.spyOn(controller.signal, 'removeEventListener');
  const fetch = jest
    .fn()
    .mockResolvedValue(response({ ok: true, data: { value: 'ready' } })) as jest.MockedFunction<
    typeof globalThis.fetch
  >;

  await expect(
    clientWith(fetch).request('/api/mobile/bootstrap', payloadSchema, {
      signal: controller.signal,
      timeoutMs: 100,
    }),
  ).resolves.toEqual({ value: 'ready' });
  expect(remove).toHaveBeenCalledTimes(1);
});

it('maps a network fetch failure to offline rather than timeout', async () => {
  const fetch = jest
    .fn()
    .mockRejectedValue(new TypeError('Network request failed')) as jest.MockedFunction<
    typeof globalThis.fetch
  >;

  // No `notSent`: a failed fetch may have reached the server before the
  // connection dropped, so nobody can say nothing was sent.
  await expect(clientWith(fetch).get('/api/mobile/bootstrap', payloadSchema)).rejects.toEqual({
    kind: 'offline',
    message: 'You appear to be offline',
  });
});

it.each([
  'https://attacker.example/api/mobile/bootstrap',
  '//attacker.example/api/mobile/bootstrap',
  '/api/../../outside',
  '/api/mobile/%2e%2e/%2e%2e/outside',
  '/api/mobile/%2E./admin',
  '/api/mobile/.%2e/admin',
  '/api/mobile/%2e%2E/admin',
  '/api/mobile/.\t./admin',
  '/api/mobile/.\n./admin',
  '/api/mobile/%2e\t./admin',
  '/api/mobile/../admin?path=/api/mobile/bootstrap',
  '/api/mobile/%2e%2e/admin#/api/mobile/bootstrap',
  '/api/mobile\\..\\..\\outside',
  '/api/%2f..%2foutside',
  '/api/%5c..%5coutside',
])('never reads or sends a bearer for a normalized path escape: %s', async (path) => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch.mockResolvedValue(response({ ok: true, data: { value: 'unsafe' } }));
  const readAuthorizedSession = jest.fn().mockResolvedValue(session('access-token'));
  const refreshAuthorizedSession = jest.fn().mockResolvedValue(session('refreshed-token'));
  const client = clientWith(fetch, { readAuthorizedSession, refreshAuthorizedSession });

  await expect(client.get(path, payloadSchema)).rejects.toMatchObject({ kind: 'incompatible' });
  expect(readAuthorizedSession).not.toHaveBeenCalled();
  expect(refreshAuthorizedSession).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects the generic API root before reading a token', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch.mockResolvedValue(response({ ok: true, data: { value: 'safe' } }));
  const readAuthorizedSession = jest.fn().mockResolvedValue(session('access-token'));

  await expect(
    clientWith(fetch, { readAuthorizedSession }).get('/api', payloadSchema),
  ).rejects.toMatchObject({ kind: 'incompatible' });
  expect(readAuthorizedSession).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['/api/chat/threads', 'GET'] as const,
  ['/api/chat/threads/11111111-1111-4111-8111-111111111111', 'GET'] as const,
  ['/api/chat/turn', 'POST'] as const,
  ['/api/chat/proposals/22222222-2222-4222-8222-222222222222/confirm', 'POST'] as const,
  ['/api/chat/proposals/22222222-2222-4222-8222-222222222222/cancel', 'POST'] as const,
])('authorizes the exact native chat route: %s', async (path, method) => {
  const fetch = jest
    .fn()
    .mockResolvedValue(response({ ok: true, data: { value: 'safe' } })) as jest.MockedFunction<
    typeof globalThis.fetch
  >;

  await expect(
    clientWith(fetch).request(path, payloadSchema, {
      body: method === 'POST' ? {} : undefined,
      method,
    }),
  ).resolves.toEqual({ value: 'safe' });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe(
    'Bearer access-token',
  );
});

// The AI-credit read the profile screen shows. A shared web route rather than
// /api/mobile/**, so it needs (and now has) its own allowlist entry — without
// it the transport refused loadAiUsage before the request ever left the device.
it('authorizes the shared AI-usage read', async () => {
  const fetch = jest
    .fn()
    .mockResolvedValue(response({ ok: true, data: { value: 'safe' } })) as jest.MockedFunction<
    typeof globalThis.fetch
  >;

  await expect(clientWith(fetch).get('/api/ai-usage', payloadSchema)).resolves.toEqual({
    value: 'safe',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe(
    'Bearer access-token',
  );
});

it.each(['/api/ai-usage/', '/api/ai-usage/extra', '/api/ai-credit'])(
  'still rejects near-miss AI-usage paths: %s',
  async (path) => {
    const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;

    await expect(clientWith(fetch).get(path, payloadSchema)).rejects.toMatchObject({
      kind: 'incompatible',
    });
    expect(fetch).not.toHaveBeenCalled();
  },
);

// "Search other stores" on the Buy landing (PM-541) is the web's own product
// search, a shared route outside /api/mobile/**. Without its entry the
// transport would refuse the search before it left the device.
it('authorizes the shared store search', async () => {
  const fetch = jest
    .fn()
    .mockResolvedValue(response({ ok: true, data: { value: 'safe' } })) as jest.MockedFunction<
    typeof globalThis.fetch
  >;

  await expect(
    clientWith(fetch).post('/api/buy/product-search', { q: 'gloves' }, payloadSchema),
  ).resolves.toEqual({ value: 'safe' });
  expect(fetch.mock.calls[0]?.[0]).toBe('https://api.example.com/api/buy/product-search');
  const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
  expect(headers.get('Authorization')).toBe('Bearer access-token');
  expect(headers.get('X-ProcureMate-Mobile-Version')).toBe(String(MOBILE_API_VERSION));
});

it.each([
  '/api/buy',
  '/api/buy/',
  '/api/buy/product-search/',
  '/api/buy/product-search/extra',
  '/api/buy/checkout',
  '/api/buy/%2e%2e/admin',
])('still rejects near-miss store-search paths: %s', async (path) => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  const readAuthorizedSession = jest.fn().mockResolvedValue(session('access-token'));

  await expect(
    clientWith(fetch, { readAuthorizedSession }).post(path, { q: 'gloves' }, payloadSchema),
  ).rejects.toMatchObject({ kind: 'incompatible', status: 0 });
  expect(readAuthorizedSession).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  '/api/chat',
  '/api/chat/',
  '/api/chat/parse',
  '/api/chat/confirm',
  '/api/chat/attachments',
  '/api/chat/threads/',
  '/api/chat/threads/not-a-uuid',
  '/api/chat/threads/11111111-1111-4111-8111-111111111111/messages',
  '/api/chat/threads/11111111-1111-4111-8111-111111111111/extra',
  '/api/chat/turn/extra',
  '/api/chat/proposals/22222222-2222-4222-8222-222222222222',
  '/api/chat/proposals/not-a-uuid/confirm',
  '/api/chat/proposals/22222222-2222-4222-8222-222222222222/approve',
  '/api/chat/proposals/22222222-2222-4222-8222-222222222222/confirm/extra',
  '/api/chat/%2e%2e/mobile/bootstrap',
  '/api/chat/threads%2f11111111-1111-4111-8111-111111111111',
  '/api/chat\\threads\\11111111-1111-4111-8111-111111111111',
])('rejects an unauthorized chat path before reading a bearer: %s', async (path) => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  const readAuthorizedSession = jest.fn().mockResolvedValue(session('access-token'));
  const refreshAuthorizedSession = jest.fn().mockResolvedValue(session('refreshed-token'));

  await expect(
    clientWith(fetch, { readAuthorizedSession, refreshAuthorizedSession }).get(path, payloadSchema),
  ).rejects.toMatchObject({ kind: 'incompatible' });
  expect(readAuthorizedSession).not.toHaveBeenCalled();
  expect(refreshAuthorizedSession).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps harmless query and fragment decoys under the mobile API origin', async () => {
  const fetch = jest
    .fn()
    .mockResolvedValue(response({ ok: true, data: { value: 'safe' } })) as jest.MockedFunction<
    typeof globalThis.fetch
  >;

  await expect(
    clientWith(fetch).get('/api/mobile/bootstrap?next=/../admin#/../../admin', payloadSchema),
  ).resolves.toEqual({ value: 'safe' });
  expect(fetch.mock.calls[0]?.[0]).toBe(
    'https://api.example.com/api/mobile/bootstrap?next=/../admin#/../../admin',
  );
});

it('keeps secure-session read failures inside the typed problem contract', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  const client = clientWith(fetch, {
    readAuthorizedSession: () => Promise.reject(new Error('secure storage unavailable')),
  });

  await expect(client.get('/api/mobile/bootstrap', payloadSchema)).rejects.toMatchObject({
    kind: 'server',
    status: 0,
  });
  expect(fetch).not.toHaveBeenCalled();
});

it('does not send a replacement identity token when cancellation wins a pending session read', async () => {
  const fetch = jest
    .fn()
    .mockResolvedValue(
      response({ ok: true, data: { value: 'other-tenant-data' } }),
    ) as jest.MockedFunction<typeof globalThis.fetch>;
  const authorizedSession = deferred<ReturnType<typeof session> | null>();
  const controller = new AbortController();
  const request = clientWith(fetch, {
    readAuthorizedSession: () => authorizedSession.promise,
  }).request('/api/mobile/today', payloadSchema, { signal: controller.signal });

  controller.abort();
  authorizedSession.resolve(session('replacement-user-token', 'user-b'));

  await expect(request).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetch).not.toHaveBeenCalled();
});

it('settles caller cancellation even when the secure-session read never resolves', async () => {
  const controller = new AbortController();
  const pending = clientWith(jest.fn(), {
    readAuthorizedSession: () => new Promise<ReturnType<typeof session> | null>(() => undefined),
  }).request('/api/mobile/bootstrap', payloadSchema, { signal: controller.signal });

  controller.abort();
  const outcome = await settlesWithin(pending, 40);

  expect(outcome).toMatchObject({ status: 'rejected', error: { kind: 'aborted' } });
});

it('settles caller cancellation while token refresh is queued behind the auth mutex', async () => {
  const mutex = createAuthMutex();
  const runMutationExclusive = jest.spyOn(mutex, 'runMutationExclusive');
  const releaseMutex = deferred<void>();
  const mutexHeld = deferred<void>();
  const held = mutex.runExclusive(() => {
    mutexHeld.resolve();
    return releaseMutex.promise;
  });
  await mutexHeld.promise;
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch.mockResolvedValue(
    response({ ok: false, error: { message: 'Unauthorized', code: 'unauthorized' } }, 401),
  );
  const refreshAuthorizedSession = jest.fn().mockResolvedValue(session('refreshed-token'));
  const controller = new AbortController();
  const pending = clientWith(fetch, {
    authStorageMutation: mutex,
    refreshAuthorizedSession,
  }).request('/api/mobile/bootstrap', payloadSchema, { signal: controller.signal });
  await waitUntil(() => runMutationExclusive.mock.calls.length === 1);

  controller.abort();
  const outcome = await settlesWithin(pending, 40);
  releaseMutex.resolve();
  await held;
  await mutex.runExclusive(() => Promise.resolve());

  expect(outcome).toMatchObject({ status: 'rejected', error: { kind: 'aborted' } });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(refreshAuthorizedSession).not.toHaveBeenCalled();
});

it('does not retry a 401 with a replacement identity token after cancellation', async () => {
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch
    .mockResolvedValueOnce(
      response({ ok: false, error: { message: 'Unauthorized', code: 'unauthorized' } }, 401),
    )
    .mockResolvedValueOnce(response({ ok: true, data: { value: 'other-tenant-data' } }));
  const refresh = deferred<ReturnType<typeof session> | null>();
  const refreshStarted = deferred<void>();
  const controller = new AbortController();
  const request = clientWith(fetch, {
    refreshAuthorizedSession: () => {
      refreshStarted.resolve();
      return refresh.promise;
    },
  }).request('/api/mobile/today', payloadSchema, { signal: controller.signal });

  await refreshStarted.promise;
  controller.abort();
  refresh.resolve(session('replacement-user-token', 'user-b'));

  await expect(request).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

function delayedAbortRejectionFetch(delayMs: number) {
  return jest.fn(
    (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => setTimeout(() => reject(new Error('cancelled later')), delayMs),
          { once: true },
        );
      }),
  ) as jest.MockedFunction<typeof globalThis.fetch>;
}

async function settlesWithin<T>(promise: Promise<T>, timeoutMs: number) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ status: 'resolved' as const, value }),
        (error: unknown) => ({ status: 'rejected' as const, error }),
      ),
      new Promise<{ status: 'pending' }>((resolve) => {
        timeout = setTimeout(() => resolve({ status: 'pending' }), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

async function waitUntil(condition: () => boolean) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('Condition did not become true');
}
