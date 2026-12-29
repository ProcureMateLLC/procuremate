import { legalConsentMetadata, LEGAL_CONSENT_VERSION } from '@procuremate/shared-types';
import { createClient } from '@supabase/supabase-js';
import WebSocket from 'ws';
import type { Page } from '@playwright/test';

const SUPA_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? 'http://localhost:54321';
const SUPA_ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const SUPA_SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';

export function serviceClient() {
  if (!SUPA_SERVICE) {
    throw new Error(
      'SUPABASE_SERVICE_ROLE_KEY must be set to run the Foundation golden-path E2E suite',
    );
  }
  return createClient(SUPA_URL, SUPA_SERVICE, {
    auth: { persistSession: false },
    // Node <22 has no global WebSocket; @supabase/realtime-js throws at client
    // construction without a transport. Tests don't use realtime, but the
    // client wires it up eagerly. Pass `ws` so construction succeeds.
    realtime: { transport: WebSocket as unknown as typeof globalThis.WebSocket },
  });
}

/**
 * Create a clean test org + owner user, sign them in, and set the
 * @supabase/ssr session cookie on the page's browser context. Both
 * `page.goto(...)` and `page.request.*(...)` then carry the auth (the
 * standalone `request` fixture does NOT share the page's cookie jar, so tests
 * must use `page.request` for authenticated API calls).
 *
 * Replaces the prior approach which POSTed to `/api/auth/login` — a route that
 * doesn't exist in this codebase, so every caller was 404ing.
 */
export async function seedTestOrg(page: Page) {
  if (!SUPA_ANON) {
    throw new Error('NEXT_PUBLIC_SUPABASE_ANON_KEY must be set to run the E2E suite');
  }
  const sb = serviceClient();
  const { data: org, error } = await sb
    .from('organizations')
    .insert({ name: `e2e-${Date.now()}`, vertical: 'other' })
    .select('id')
    .single();
  if (error) throw error;
  if (!org) throw new Error('seedTestOrg: organizations insert returned no row');

  const email = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`;
  const password = 'e2e-pass-12345';
  const auth = await sb.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: legalConsentMetadata(LEGAL_CONSENT_VERSION, new Date().toISOString()),
  });
  if (auth.error) throw auth.error;
  if (!auth.data.user) throw new Error('seedTestOrg: createUser returned no user');
  const userId = auth.data.user.id;

  await sb.from('users').insert({
    id: userId,
    organization_id: org.id,
    email,
    name: 'E2E',
    role: 'owner',
  });

  // Sign in via the Supabase auth REST endpoint and mint the @supabase/ssr
  // cookie shape (base64-encoded session prefixed with `base64-`), then set it
  // on the browser context.
  const tokenRes = await page.request.post(`${SUPA_URL}/auth/v1/token?grant_type=password`, {
    headers: { 'Content-Type': 'application/json', apikey: SUPA_ANON },
    data: { email, password },
  });
  if (!tokenRes.ok()) {
    throw new Error(`signin failed: ${tokenRes.status()} ${await tokenRes.text()}`);
  }
  const session = await tokenRes.json();
  const projectRef = SUPA_URL.match(/https:\/\/([^.]+)\./)?.[1] ?? 'localhost';
  const cookieValue = `base64-${Buffer.from(JSON.stringify(session)).toString('base64')}`;

  // Anchor the cookie to the app's real origin. page.goto('/') resolves against
  // the configured baseURL (localhost:3000 locally, PLAYWRIGHT_BASE_URL in CI)
  // and follows the unauthenticated → /login redirect — either way page.url()
  // is now on the app origin.
  await page.goto('/');
  const appOrigin = new URL(page.url()).origin;
  await page.context().addCookies([
    {
      name: `sb-${projectRef}-auth-token`,
      value: cookieValue,
      url: appOrigin,
      httpOnly: false,
      secure: appOrigin.startsWith('https'),
      sameSite: 'Lax',
    },
  ]);

  return { orgId: org.id as string, userId, email };
}

export async function seedCanonical(name = 'Gloves') {
  const sb = serviceClient();
  const { data, error } = await sb
    .from('canonical_items')
    .insert({ canonical_name: name, vertical: 'other', category: 'consumable' })
    .select('id')
    .single();
  if (error) throw error;
  if (!data) throw new Error('seedCanonical: canonical_items insert returned no row');
  return data.id as string;
}
