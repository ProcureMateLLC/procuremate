import { GoTrueClient } from '@supabase/auth-js';
import type { SupportedStorage } from '@supabase/supabase-js';

function createMemoryStorage(): SupportedStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => Promise.resolve(values.get(key) ?? null),
    removeItem: (key) => {
      values.delete(key);
      return Promise.resolve();
    },
    setItem: (key, value) => {
      values.set(key, value);
      return Promise.resolve();
    },
  };
}

it('characterizes installed auth-js flow ids, callback keys, and one-shot verifier cleanup', async () => {
  const storage = createMemoryStorage();
  const fetch = jest.fn().mockResolvedValue(
    new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'bad code' }), {
      headers: { 'content-type': 'application/json' },
      status: 400,
    }),
  );
  const client = new GoTrueClient({
    autoRefreshToken: false,
    detectSessionInUrl: false,
    experimental: { appendPkceFlowIdToRedirects: true },
    fetch,
    flowType: 'pkce',
    headers: {},
    persistSession: true,
    storage,
    storageKey: 'characterization',
    url: 'https://project.supabase.co/auth/v1',
  });

  const started = await client.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: 'procuremate://auth/callback',
      skipBrowserRedirect: true,
    },
  });

  expect(started.error).toBeNull();
  expect(started.data.flowId).toMatch(/^[a-zA-Z0-9_-]{8,64}$/);
  const flowId = started.data.flowId as string;
  const authorizeUrl = new URL(started.data.url as string);
  const redirectUrl = new URL(authorizeUrl.searchParams.get('redirect_to') as string);
  expect(redirectUrl.searchParams.getAll('sb_flow_id')).toEqual([flowId]);

  const verifierKey = `characterization-flow-${flowId}-code-verifier`;
  expect(storage.values.get(verifierKey)).toBeTruthy();

  await expect(client.exchangeCodeForSession('bad-code', { flowId })).resolves.toMatchObject({
    error: expect.anything(),
  });
  expect(storage.values.has(verifierKey)).toBe(false);
});

it.each([
  {
    endpoint: '/signup',
    start: (client: GoTrueClient, redirectTo: string) =>
      client.signUp({
        email: 'person@example.com',
        password: 'password-for-characterization',
        options: { emailRedirectTo: redirectTo },
      }),
    response: { session: null, user: { id: 'user-for-characterization' } },
  },
  {
    endpoint: '/recover',
    start: (client: GoTrueClient, redirectTo: string) =>
      client.resetPasswordForEmail('person@example.com', { redirectTo }),
    response: {},
  },
])(
  'characterizes email PKCE slot/index and preserved redirect for $endpoint',
  async ({ endpoint, response, start }) => {
    const storage = createMemoryStorage();
    let requestedUrl: string | undefined;
    const fetch = jest.fn().mockImplementation((input: string | URL | Request) => {
      requestedUrl = String(input);
      return Promise.resolve(
        new Response(JSON.stringify(response), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        }),
      );
    });
    const client = new GoTrueClient({
      autoRefreshToken: false,
      detectSessionInUrl: false,
      experimental: { appendPkceFlowIdToRedirects: true },
      fetch,
      flowType: 'pkce',
      headers: {},
      persistSession: true,
      storage,
      storageKey: 'email-characterization',
      url: 'https://project.supabase.co/auth/v1',
    });
    const originalRedirect =
      'https://www.procuremateai.com/auth/callback?pm_intent=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

    const result = await start(client, originalRedirect);

    expect(result.error).toBeNull();
    expect(requestedUrl).toBeDefined();
    const requestUrl = new URL(requestedUrl!);
    expect(requestUrl.pathname).toBe(`/auth/v1${endpoint}`);
    const redirect = new URL(requestUrl.searchParams.get('redirect_to')!);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(
      'https://www.procuremateai.com/auth/callback',
    );
    expect(redirect.searchParams.get('pm_intent')).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const flowId = redirect.searchParams.get('sb_flow_id');
    expect(flowId).toMatch(/^[a-zA-Z0-9_-]{8,64}$/);
    expect(redirect.searchParams.getAll('sb_flow_id')).toEqual([flowId]);
    expect(JSON.parse(storage.values.get('email-characterization-flows-code-verifier')!)).toEqual([
      flowId,
    ]);
    expect(storage.values.get(`email-characterization-flow-${flowId}-code-verifier`)).toBeTruthy();
  },
);
