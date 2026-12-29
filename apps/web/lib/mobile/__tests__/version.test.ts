import { MOBILE_API_VERSION_HEADER } from '@procuremate/shared-types';
import { describe, expect, it } from 'vitest';
import { requireCompatibleMobileApiVersion, requireMobileApiVersion } from '../version';

function request(version?: string): Request {
  return new Request('http://test/api/mobile/bootstrap', {
    headers: version === undefined ? undefined : { [MOBILE_API_VERSION_HEADER]: version },
  });
}

async function expectUpdateRequired(version?: string) {
  const response = requireMobileApiVersion(request(version));
  expect(response?.status).toBe(409);
  await expect(response?.json()).resolves.toEqual({
    ok: false,
    error: {
      message: 'Update ProcureMate to continue',
      code: 'mobile_version',
    },
  });
}

describe('requireMobileApiVersion', () => {
  it('accepts the supported mobile API version', () => {
    expect(requireMobileApiVersion(request('2'))).toBeNull();
  });

  it('rejects a missing mobile API version', async () => {
    await expectUpdateRequired();
  });

  it('rejects a malformed mobile API version', async () => {
    await expectUpdateRequired('not-a-version');
  });

  it('rejects the retired v1 mobile API version', async () => {
    await expectUpdateRequired('1');
  });

  it('rejects a newer mobile API version', async () => {
    await expectUpdateRequired('3');
  });
});

describe('requireCompatibleMobileApiVersion', () => {
  it('keeps ordinary web callers compatible when no mobile header is present', () => {
    expect(requireCompatibleMobileApiVersion(request())).toBeNull();
  });

  it('accepts the current mobile bundle on a shared route', () => {
    expect(requireCompatibleMobileApiVersion(request('2'))).toBeNull();
  });

  it('rejects an incompatible mobile bundle on a shared route', async () => {
    const response = requireCompatibleMobileApiVersion(request('1'));
    expect(response?.status).toBe(409);
    await expect(response?.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'mobile_version' },
    });
  });
});
