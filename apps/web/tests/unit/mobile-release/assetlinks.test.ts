import { beforeEach, describe, expect, it, vi } from 'vitest';

const getEnvMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/env', () => ({ getEnv: getEnvMock }));

import { GET } from '../../../app/.well-known/assetlinks.json/route';

const FINGERPRINT =
  '14:6D:E9:83:C5:73:06:50:D8:EE:B9:95:2F:34:FC:64:16:A0:83:42:E6:1D:BE:A8:8A:04:96:B2:3F:CF:44:E5';

beforeEach(() => {
  vi.clearAllMocks();
  getEnvMock.mockReturnValue({ ANDROID_APP_SIGNING_SHA256_FINGERPRINTS: undefined });
});

describe('GET /.well-known/assetlinks.json', () => {
  // 404, not a placeholder statement: a made-up fingerprint would just be a
  // differently-shaped verification failure, while a 404 keeps "not
  // provisioned yet" distinguishable from "misconfigured".
  it('refuses to serve a statement before the signing fingerprints exist', async () => {
    const response = GET();

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining('not provisioned'),
    });
  });

  it('serves the app-links statement for every provisioned signer', async () => {
    getEnvMock.mockReturnValue({
      ANDROID_APP_SIGNING_SHA256_FINGERPRINTS: ` ${FINGERPRINT.toLowerCase()} , ${FINGERPRINT} `,
    });

    const response = GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('public');
    await expect(response.json()).resolves.toEqual([
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: 'com.procuremate.app',
          sha256_cert_fingerprints: [FINGERPRINT, FINGERPRINT],
        },
      },
    ]);
  });

  it('drops anything that is not a colon-separated SHA-256 fingerprint', async () => {
    getEnvMock.mockReturnValue({
      ANDROID_APP_SIGNING_SHA256_FINGERPRINTS: 'not-a-fingerprint,AB:CD',
    });

    expect(GET().status).toBe(404);
  });
});
