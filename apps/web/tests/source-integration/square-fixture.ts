import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { afterEach } from 'vitest';
import { loadSquareConnections } from '@/lib/pos/square/source-store';
import { controlSquareSource } from '@/lib/pos/square/sync-store';
import { squareAuthorizationStore } from '@/lib/pos/square/source-store';
import { beginSquareAuthorization, finishSquareAuthorization } from '@/lib/pos/square/oauth';
import {
  squareReadScopes,
  type SquareConfig,
  type SquareConsent,
} from '@/lib/pos/square/connection-contracts';
export const squareTestConfig: SquareConfig = {
  clientId: 'LOCAL-SQUARE-APP',
  clientSecret: 'synthetic-secret',
  environment: 'sandbox',
  appOrigin: 'http://localhost:3318',
};
export const squareTestConsent: SquareConsent = {
  version: 'square-consent-v1',
  environment: 'sandbox',
  locationIds: ['LOCATION1'],
  historyDays: 30,
  ownAnalytics: true,
  sourceRights: true,
  acknowledged: true,
};
const owned: { client: SupabaseClient<Database>; id: string }[] = [];
afterEach(async () => {
  for (const { client, id } of owned.splice(0)) {
    if (!(await client.auth.getSession()).data.session) continue;
    if ((await loadSquareConnections(client)).some((c) => c.id === id && c.status === 'active'))
      await controlSquareSource(client, id, 'pause');
  }
});
export async function authorizeTestSquare(
  authenticated: SupabaseClient<Database>,
  service: SupabaseClient<Database>,
  merchantId: string,
  expiresAt = Date.now() + 3600000,
) {
  const store = squareAuthorizationStore(authenticated, service),
    start = await beginSquareAuthorization(squareTestConfig, squareTestConsent, store);
  // Only external HTTP is doubled. Auth, one-use state/proof, encryption and SQL are real.
  const http: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === '/oauth2/token')
      return Response.json({
        access_token: 'synthetic-access',
        refresh_token: 'synthetic-refresh',
        token_type: 'bearer',
        merchant_id: merchantId,
        expires_at: new Date(expiresAt).toISOString(),
      });
    if (path === '/oauth2/token/status')
      return Response.json({
        client_id: squareTestConfig.clientId,
        merchant_id: merchantId,
        expires_at: new Date(expiresAt).toISOString(),
        scopes: squareReadScopes,
      });
    if (path === '/v2/locations')
      return Response.json({
        locations: [{ id: 'LOCATION1', merchant_id: merchantId, status: 'ACTIVE' }],
      });
    throw Error('Unexpected provider request');
  };
  const result = await finishSquareAuthorization(
    squareTestConfig,
    { state: new URL(start.authorizationUrl).searchParams.get('state')!, code: 'synthetic-code' },
    start.cookie.value,
    store,
    { fetch: http },
  );
  owned.push({ client: authenticated, id: result.connectionId });
  return result;
}
