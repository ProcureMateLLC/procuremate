import { Buffer } from 'node:buffer';
import { createPrivateKey, sign } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const appId = '6796141472';
const bundleId = 'com.procuremate.app';
const origin = 'https://api.appstoreconnect.apple.com';
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const state = (value) => (typeof value === 'string' && /^[A-Z_]{1,80}$/.test(value) ? value : null);
const missingBuildMessage = 'Apple status did not find the matching build.';
const retryableStatusError = (error) =>
  error instanceof Error &&
  (error.message === 'Apple status request failed or timed out.' ||
    /^Apple status request returned HTTP (408|425|429|5\d\d)\.$/.test(error.message));

// Only GET requests, scoped to this app/build. Never log provider bodies or credentials.
export async function readAppleBuildStatus(env, request = fetch, now = Date.now()) {
  const version = env.APPLE_STATUS_VERSION;
  const build = env.APPLE_STATUS_BUILD;
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || !/^\d{1,10}$/.test(build ?? '')) {
    throw new Error('Apple status requires a version and numeric build number.');
  }
  const keyId = env.APP_STORE_CONNECT_KEY_ID;
  const issuer = env.APP_STORE_CONNECT_ISSUER_ID;
  if (!/^[A-Z0-9]{10}$/.test(keyId ?? '') || !/^[a-f\d-]{36}$/i.test(issuer ?? '')) {
    throw new Error('Apple status credentials are missing or invalid.');
  }
  const paths = [
    `/v1/apps/${appId}`,
    `/v1/builds?${new URLSearchParams({
      'filter[app]': appId,
      'filter[version]': build,
      include: 'buildBetaDetail,preReleaseVersion',
      limit: '200',
    })}`,
  ];
  let token;
  try {
    const key = createPrivateKey(Buffer.from(env.APP_STORE_CONNECT_KEY_BASE64 ?? '', 'base64'));
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
      throw new Error();
    }
    const issuedAt = Math.floor(now / 1000);
    const unsigned = `${encode({ alg: 'ES256', kid: keyId, typ: 'JWT' })}.${encode({
      iss: issuer,
      iat: issuedAt,
      exp: issuedAt + 120,
      aud: 'appstoreconnect-v1',
      scope: paths.map((path) => `GET ${path}`),
    })}`;
    token = `${unsigned}.${sign('sha256', Buffer.from(unsigned), {
      key,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url')}`;
  } catch {
    throw new Error('Apple status signing key is missing or invalid.');
  }
  async function get(path) {
    let response;
    try {
      response = await request(`${origin}${path}`, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      });
    } catch {
      throw new Error('Apple status request failed or timed out.');
    }
    if (!response.ok) throw new Error(`Apple status request returned HTTP ${response.status}.`);
    try {
      return await response.json();
    } catch {
      throw new Error('Apple status response was not valid JSON.');
    }
  }
  const app = await get(paths[0]);
  if (app.data?.id !== appId || app.data?.attributes?.bundleId !== bundleId) {
    throw new Error('Apple status app identity did not match ProcureMate.');
  }
  const result = await get(paths[1]);
  if (!Array.isArray(result.data)) throw new Error('Apple status build response was invalid.');
  const included = Array.isArray(result.included) ? result.included : [];
  const related = (row, relationship, type) => {
    const id = row.relationships?.[relationship]?.data?.id;
    return included.find((item) => item.type === type && item.id === id)?.attributes;
  };
  const matches = result.data.filter(
    (row) =>
      row.type === 'builds' &&
      row.attributes?.version === build &&
      related(row, 'preReleaseVersion', 'preReleaseVersions')?.version === version,
  );
  if (matches.length === 0) throw new Error(missingBuildMessage);
  if (matches.length !== 1) throw new Error('Apple status found more than one matching build.');
  const row = matches[0];
  const beta = related(row, 'buildBetaDetail', 'buildBetaDetails');
  return {
    bundleId,
    version,
    build,
    processingState: state(row.attributes.processingState),
    expired: typeof row.attributes.expired === 'boolean' ? row.attributes.expired : null,
    internalBuildState: state(beta?.internalBuildState),
    externalBuildState: state(beta?.externalBuildState),
  };
}

export async function waitForValidAppleBuild(
  env,
  request = fetch,
  {
    timeoutMs = 20 * 60 * 1000,
    pollMs = 15 * 1000,
    now = Date.now,
    sleep = (delay) => new Promise((resolve) => setTimeout(resolve, delay)),
  } = {},
) {
  const deadline = now() + timeoutMs;
  while (true) {
    let result;
    try {
      result = await readAppleBuildStatus(env, request, now());
    } catch (error) {
      if (!(
        error instanceof Error &&
        (error.message === missingBuildMessage || retryableStatusError(error))
      )) {
        throw error;
      }
    }
    if (result?.processingState === 'VALID' && result.expired === false) return result;
    if (
      result?.expired === true ||
      result?.processingState === 'FAILED' ||
      result?.processingState === 'INVALID'
    ) {
      throw new Error('Apple status rejected the uploaded build.');
    }
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error('Apple status timed out waiting for a valid build.');
    await sleep(Math.min(pollMs, remaining));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result =
      process.env.APPLE_STATUS_WAIT_FOR_VALID === 'true'
        ? await waitForValidAppleBuild(process.env)
        : await readAppleBuildStatus(process.env);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    // All expected errors above contain fixed text and, at most, an HTTP status.
    const message =
      error instanceof Error && error.message.startsWith('Apple status ')
        ? error.message
        : 'Apple status failed.';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
