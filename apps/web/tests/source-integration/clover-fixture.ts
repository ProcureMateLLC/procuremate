import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { afterEach } from 'vitest';
import { controlCloverSource } from '@/lib/pos/clover/sync-store';
import { loadCloverConnections } from '@/lib/pos/clover/source-store';
import { cloverAuthorizationStore } from '@/lib/pos/clover/source-store';
import { beginCloverAuthorization, finishCloverAuthorization } from '@/lib/pos/clover/oauth';
import type { CloverConfig, CloverConsent } from '@/lib/pos/clover/connection-contracts';

export const cloverTestConfig: CloverConfig = {
  clientId: 'LOCALAPP',
  clientSecret: 'synthetic-local-secret',
  environment: 'sandbox',
  appOrigin: 'http://localhost:3318',
};
export const cloverTestConsent: CloverConsent = {
  version: 'clover-consent-v1',
  environment: 'sandbox',
  historyDays: 30,
  ownAnalytics: true,
  sourceRights: true,
  acknowledged: true,
};
const owned: { client: SupabaseClient<Database>; id: string }[] = [];
afterEach(async () => {
  for (const { client, id } of owned.splice(0)) {
    if (!(await client.auth.getSession()).data.session) continue;
    if ((await loadCloverConnections(client)).some((c) => c.id === id && c.status === 'active'))
      await controlCloverSource(client, id, 'pause');
  }
});
export async function authorizeTestClover(
  authenticated: SupabaseClient<Database>,
  service: SupabaseClient<Database>,
  merchantId: string,
  expiresAt = Date.now() + 3600000,
) {
  const store = cloverAuthorizationStore(authenticated, service);
  const start = await beginCloverAuthorization(cloverTestConfig, cloverTestConsent, store);
  const state = new URL(start.authorizationUrl).searchParams.get('state')!;
  // ONLY Clover HTTP is doubled; state, Auth, proof, encryption and SQL binding are real.
  const provider: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === '/oauth/v2/token')
      return Response.json({
        access_token: 'synthetic-access',
        refresh_token: 'synthetic-refresh',
        access_token_expiration: Math.floor(expiresAt / 1000),
        refresh_token_expiration: Math.floor(Date.now() / 1000) + 86400,
      });
    if (path === `/v3/merchants/${merchantId}`) return Response.json({ id: merchantId });
    if (
      [
        `/v3/merchants/${merchantId}/orders`,
        `/v3/merchants/${merchantId}/payments`,
        `/v3/merchants/${merchantId}/items`,
      ].includes(path)
    )
      return Response.json({ elements: [] });
    throw Error('Unexpected test provider request');
  };
  const result = await finishCloverAuthorization(
    cloverTestConfig,
    { state, code: 'synthetic-code', merchantId, clientId: cloverTestConfig.clientId },
    start.cookie.value,
    store,
    { fetch: provider },
  );
  owned.push({ client: authenticated, id: result.connectionId });
  return result;
}
