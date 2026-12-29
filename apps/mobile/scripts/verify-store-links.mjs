import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const packageName = 'com.procuremate.app';
const fingerprintPattern = /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/;

/** Anonymous, read-only checks. A passing link check is not device acceptance. */
export async function verifyStoreLinks({
  origin,
  appleAppId,
  androidFingerprint,
  fetchImpl = fetch,
}) {
  const base = new URL(origin);
  if (
    base.protocol !== 'https:' ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    base.pathname !== '/'
  ) {
    throw new Error('Supply a public HTTPS origin without credentials, paths or URL parameters.');
  }
  if (!appleAppId?.endsWith(`.${packageName}`) || appleAppId === `.${packageName}`) {
    throw new Error('Supply the Apple team ID followed by .com.procuremate.app.');
  }
  const fingerprint = androidFingerprint?.trim().toUpperCase();
  if (!fingerprint || !fingerprintPattern.test(fingerprint)) {
    throw new Error(
      'Supply the SHA-256 app signing certificate fingerprint from Play Console, with colon separators.',
    );
  }

  const checks = [
    { path: '/support', heading: 'ProcureMate support' },
    { path: '/account-deletion', heading: 'Delete your ProcureMate account' },
    { path: '/privacy', heading: 'Privacy policy' },
    { path: '/.well-known/apple-app-site-association' },
    { path: '/.well-known/assetlinks.json' },
  ];

  return Promise.all(
    checks.map(async ({ path, heading }) => {
      try {
        const response = await fetchImpl(new URL(path, base), {
          redirect: 'manual',
          credentials: 'omit',
          signal: AbortSignal.timeout(10_000),
        });
        if (response.status !== 200)
          throw new Error(`Expected HTTP 200 without redirects; received ${response.status}.`);
        const type = response.headers.get('content-type') ?? '';
        if (heading) {
          if (!type.includes('text/html')) throw new Error('Expected an HTML page.');
          const html = await response.text();
          const headings = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map((match) =>
            match[1]
              .replace(/<[^>]*>/g, '')
              .replace(/\s+/g, ' ')
              .trim(),
          );
          if (!headings.includes(heading))
            throw new Error('Public page does not contain its expected heading.');
        } else {
          if (!type.includes('application/json'))
            throw new Error('Expected an association JSON response.');
          let data;
          try {
            data = await response.json();
          } catch {
            throw new Error('Association response is not valid JSON.');
          }
          if (path.endsWith('apple-app-site-association')) {
            const details = data?.applinks?.details;
            if (
              !Array.isArray(details) ||
              !details.some(
                (entry) =>
                  entry?.appID === appleAppId &&
                  Array.isArray(entry.paths) &&
                  entry.paths.includes('/auth/callback*'),
              )
            ) {
              throw new Error(
                'Apple association does not authorize this app and its authentication callback.',
              );
            }
          } else if (
            !Array.isArray(data) ||
            !data.some(
              (entry) =>
                entry?.relation?.includes('delegate_permission/common.handle_all_urls') &&
                entry?.target?.namespace === 'android_app' &&
                entry.target.package_name === packageName &&
                Array.isArray(entry.target.sha256_cert_fingerprints) &&
                entry.target.sha256_cert_fingerprints.some(
                  (value) => typeof value === 'string' && value.toUpperCase() === fingerprint,
                ),
            )
          ) {
            throw new Error(
              'Android association does not authorize the expected package and Play signing certificate.',
            );
          }
        }
        return { path, ok: true };
      } catch (error) {
        // Never expose arbitrary transport errors or server response bodies.
        const known =
          /^(Expected |Public page |Association response |Apple association |Android association )/;
        return {
          path,
          ok: false,
          error:
            error instanceof Error && known.test(error.message)
              ? error.message
              : 'Request failed or exceeded its ten-second deadline.',
        };
      }
    }),
  );
}

async function run() {
  try {
    const { values } = parseArgs({
      options: {
        origin: { type: 'string' },
        'apple-app-id': { type: 'string' },
        'android-fingerprint': { type: 'string' },
      },
    });
    const results = await verifyStoreLinks({
      origin: values.origin,
      appleAppId: values['apple-app-id'],
      androidFingerprint: values['android-fingerprint'],
    });
    process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
    if (results.some((result) => !result.ok)) process.exitCode = 1;
  } catch {
    process.stderr.write(
      'Usage: verify-store-links.mjs --origin https://www.procuremateai.com --apple-app-id TEAM.com.procuremate.app --android-fingerprint AA:BB:... (32 bytes)\n',
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run();
