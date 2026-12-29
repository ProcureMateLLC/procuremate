import { createHash, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const callbackBase = 'procuremate://auth/callback';

function authOrigin(value) {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    !/^[a-z0-9]+\.supabase\.co$/.test(url.hostname) ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new Error('Supply the hosted Supabase HTTPS project origin.');
  return url.origin;
}

async function redirectedUrl(fetchImpl, url, headers = {}) {
  const response = await fetchImpl(url, {
    redirect: 'manual',
    credentials: 'omit',
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status !== 302) throw new Error('Expected an authentication redirect.');
  const location = response.headers.get('location');
  if (!location) throw new Error('Authentication redirect is missing.');
  return { response, location: new URL(location) };
}

/**
 * Start and deliberately deny synthetic OAuth flows. Never contacts Google,
 * signs in a person, exchanges an authorization code, or changes user records.
 * Supabase creates short-lived flow state; state/cookies never enter the report.
 * This verifies live redirect routing, not Google/device sign-in acceptance.
 */
export async function verifyAuthRedirect({ supabaseUrl, fetchImpl = fetch }) {
  const origin = authOrigin(supabaseUrl);
  const flowId = randomBytes(16).toString('hex');
  const expected = `${callbackBase}?sb_flow_id=${flowId}`;
  const cases = [
    { name: 'native callback accepted', redirect: expected, allowed: true },
    {
      name: 'other host rejected',
      redirect: `procuremate://other/callback?sb_flow_id=${flowId}`,
      allowed: false,
    },
    {
      name: 'other path rejected',
      redirect: `procuremate://auth/other?sb_flow_id=${flowId}`,
      allowed: false,
    },
    {
      name: 'callback suffix rejected',
      redirect: `${callbackBase}Xsb_flow_id=${flowId}`,
      allowed: false,
    },
  ];
  const results = [];
  for (const check of cases) {
    try {
      const challenge = createHash('sha256').update(randomBytes(32)).digest('base64url');
      const authorize = new URL('/auth/v1/authorize', origin);
      authorize.search = new URLSearchParams({
        provider: 'google',
        redirect_to: check.redirect,
        code_challenge: challenge,
        code_challenge_method: 's256',
      }).toString();
      const { response, location: provider } = await redirectedUrl(fetchImpl, authorize);
      if (
        provider.origin !== 'https://accounts.google.com' ||
        provider.username ||
        provider.password
      ) {
        throw new Error('Expected Google authorization destination.');
      }
      const state = provider.searchParams.get('state');
      if (!state || state.length > 8192) throw new Error('Missing authentication flow state.');
      // Return only this request's cookies to the exact original Supabase origin.
      const cookie = response.headers
        .getSetCookie()
        .map((entry) => entry.split(';')[0])
        .join('; ');
      const denied = new URL('/auth/v1/callback', origin);
      denied.search = new URLSearchParams({
        state,
        error: 'access_denied',
        error_description: 'mobile_release_redirect_probe',
      }).toString();
      const { location: returned } = await redirectedUrl(
        fetchImpl,
        denied,
        cookie ? { cookie } : {},
      );
      const params = new URLSearchParams(returned.hash.slice(1));
      if (params.get('error') !== 'access_denied')
        throw new Error('Expected deliberately denied OAuth flow.');
      returned.hash = '';
      // Hosted Auth may duplicate provider-denial fields into the query string.
      returned.searchParams.delete('error');
      returned.searchParams.delete('error_description');
      if (check.allowed ? returned.href !== expected : returned.protocol === 'procuremate:') {
        throw new Error('Mobile redirect allow list is missing or too broad.');
      }
      results.push({ check: check.name, ok: true });
    } catch {
      // Do not log exceptions: network/parser errors can embed OAuth state or cookies.
      results.push({ check: check.name, ok: false });
    }
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const results = await verifyAuthRedirect({ supabaseUrl: process.env.EXPO_PUBLIC_SUPABASE_URL });
    process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
    if (results.some((result) => !result.ok)) process.exitCode = 1;
  } catch {
    process.stderr.write(
      'Mobile auth redirect verification could not run. Check the Supabase project origin.\n',
    );
    process.exitCode = 1;
  }
}
