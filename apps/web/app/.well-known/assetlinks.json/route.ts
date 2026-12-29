import { getEnv } from '@/lib/env';

/**
 * The Android half of universal links — the counterpart of the
 * apple-app-site-association route next door. app.config.ts declares its
 * https intent filters with `autoVerify: true`, and on Android 12+ an
 * unverified autoVerify link opens the BROWSER, not the app: without this
 * file every https deep link in that list is dead on Android.
 *
 * Verification needs the SHA-256 fingerprints of the certificates the
 * installed app is actually signed with. Those do not exist until the
 * signing keys do, so the fingerprints come from env
 * (`ANDROID_APP_SIGNING_SHA256_FINGERPRINTS`) and the route 404s while it is
 * unset — deliberately: serving a statement with a placeholder fingerprint
 * would just be a differently-shaped verification failure, and a 404 keeps
 * "not provisioned yet" distinguishable from "misconfigured".
 */
export const dynamic = 'force-dynamic';

export function GET(): Response {
  const fingerprints = (getEnv().ANDROID_APP_SIGNING_SHA256_FINGERPRINTS ?? '')
    .split(',')
    .map((fingerprint) => fingerprint.trim().toUpperCase())
    .filter((fingerprint) => /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/.test(fingerprint));

  if (fingerprints.length === 0) {
    return Response.json(
      { error: 'Android app signing fingerprints are not provisioned yet' },
      { status: 404 },
    );
  }

  return Response.json(
    [
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: 'com.procuremate.app',
          sha256_cert_fingerprints: fingerprints,
        },
      },
    ],
    {
      headers: {
        'Cache-Control': 'public, max-age=3600, s-maxage=3600',
      },
    },
  );
}
