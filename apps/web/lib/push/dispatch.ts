import crypto from 'node:crypto';
import http2 from 'node:http2';
import { MOBILE_NEEDS_REVIEW_URL } from '@procuremate/shared-types';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { getEnv } from '@/lib/env';
import { logger } from '@/lib/logger';

/**
 * APNs (iOS) push dispatch for needs-review alerts. NO Firebase: iOS goes straight
 * to Apple, Android uses the in-app badge instead. This is the send-side structure,
 * built to Apple's HTTP/2 + ES256 provider-token spec. It is a **no-op unless the
 * Apple creds are configured**, so it ships safely; end-to-end verification needs a
 * real `.p8` key + a device (the no-op path is unit-tested).
 *
 * Wired at the needs_review landing seam: the agent ingestion route
 * (`app/api/agent/results`), after apply_inference_result gates a fresh result to
 * needs_review. It calls `notifyOrgNeedsReview(orgId, openCount)` best-effort.
 */
export function apnsConfigured(): boolean {
  const e = getEnv();
  return Boolean(e.APNS_KEY_ID && e.APNS_TEAM_ID && e.APNS_KEY_P8 && e.APNS_BUNDLE_ID);
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

// Apple returns 429 TooManyProviderTokenUpdates if provider tokens are minted
// too often — the guidance is to reuse one for ~20-60 min. Cache it so bursty
// needs-review traffic across orgs doesn't rotate the token on every send.
let cachedJwt: { token: string; mintedAt: number } | null = null;
const PROVIDER_TOKEN_TTL_MS = 40 * 60 * 1000;

/** APNs provider JWT (ES256, signed with the .p8 key), reused for ~40 min. */
function providerToken(): string {
  const now = Date.now();
  if (cachedJwt && now - cachedJwt.mintedAt < PROVIDER_TOKEN_TTL_MS) return cachedJwt.token;
  const e = getEnv();
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: e.APNS_KEY_ID }));
  const payload = b64url(JSON.stringify({ iss: e.APNS_TEAM_ID, iat: Math.floor(now / 1000) }));
  const signer = crypto.createSign('SHA256');
  signer.update(`${header}.${payload}`);
  const sig = signer.sign({ key: e.APNS_KEY_P8!, dsaEncoding: 'ieee-p1363' });
  const token = `${header}.${payload}.${b64url(sig)}`;
  cachedJwt = { token, mintedAt: now };
  return token;
}

function sendOne(token: string, jwt: string, body: string): Promise<void> {
  const e = getEnv();
  const client = http2.connect(e.APNS_HOST);
  let deadline: ReturnType<typeof setTimeout>;
  return new Promise<void>((resolve, reject) => {
    // These notifications are best-effort after the inventory transaction. A
    // stalled APNs connection must not hold that successful API response open.
    deadline = setTimeout(() => reject(new Error('APNs request timed out')), 10_000);
    client.on('error', reject);
    client.on('close', () => reject(new Error('APNs connection closed')));
    const req = client.request({
      ':method': 'POST',
      ':path': `/3/device/${token}`,
      authorization: `bearer ${jwt}`,
      'apns-topic': e.APNS_BUNDLE_ID!,
      'apns-push-type': 'alert',
    });
    let status = 0;
    req.on('response', (h) => {
      status = Number(h[':status']);
    });
    req.setEncoding('utf8');
    req.on('data', () => undefined);
    req.on('end', () =>
      status >= 200 && status < 300 ? resolve() : reject(new Error(`APNs ${status}`)),
    );
    req.on('error', reject);
    req.on('close', () => reject(new Error('APNs stream closed')));
    req.end(body);
  }).finally(() => {
    clearTimeout(deadline);
    client.destroy();
  });
}

/** Push a needs-review alert to all of an org's iOS devices. No-op if unconfigured. */
export async function notifyOrgNeedsReview(orgId: string, count: number): Promise<void> {
  if (!apnsConfigured()) return;
  const admin = createServiceRoleClient();
  const { data, error } = await admin
    .from('device_tokens')
    .select('token')
    .eq('organization_id', orgId)
    .eq('platform', 'ios');
  if (error) {
    // A real query fault (RLS/schema/connection) — distinct from "no iOS
    // devices". Log it so a systemic push outage is visible, not silent.
    logger.warn('apns: device_tokens query failed', {
      organization_id: orgId,
      error: error.message,
    });
    return;
  }
  if (!data || data.length === 0) return; // genuine no-op: no registered iOS devices

  const jwt = providerToken();
  const body = JSON.stringify({
    aps: {
      alert: {
        title: 'Needs review',
        body: `${count} detection${count === 1 ? '' : 's'} to review`,
      },
      sound: 'default',
      badge: count,
    },
    // Deep link — the SHARED constant, not a hand-written path: the client's
    // URL allowlist only stages full approved URLs, so a bare path here used
    // to fail its own parse and every tap just foregrounded the app. Custom
    // keys live OUTSIDE `aps` (APNs rejects unknown keys inside it); for a
    // raw-APNs push the client reads them from the notification trigger's
    // payload as well as content.data.
    route: MOBILE_NEEDS_REVIEW_URL,
  });

  await Promise.allSettled(
    (data as { token: string }[]).map((d) =>
      sendOne(d.token, jwt, body).catch((e) =>
        logger.warn('apns send failed', { error: e instanceof Error ? e.message : String(e) }),
      ),
    ),
  );
}
