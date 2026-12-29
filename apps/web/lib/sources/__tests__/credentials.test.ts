import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openSourceCredential, sealSourceCredential } from '../credentials';

vi.mock('server-only', () => ({}));
const config = vi.hoisted(() => ({
  SOURCE_CREDENTIAL_KEYS: '',
  SOURCE_CREDENTIAL_ACTIVE_KEY_ID: 'a',
}));
vi.mock('@/lib/env', () => ({ getEnv: () => config }));
const binding = {
  organizationId: '00000000-0000-4000-8000-000000000001',
  connectionId: '00000000-0000-4000-8000-000000000002',
  provider: 'gmail' as const,
};
afterEach(() => {
  config.SOURCE_CREDENTIAL_KEYS = '';
  config.SOURCE_CREDENTIAL_ACTIVE_KEY_ID = 'a';
});
const key = () => randomBytes(32).toString('base64');

describe('source credentials', () => {
  it('round trips using authenticated encryption and a fresh nonce, with no plaintext in the envelope', () => {
    config.SOURCE_CREDENTIAL_KEYS = JSON.stringify({ a: key() });
    const payload = { accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh' };
    const one = sealSourceCredential(binding, payload),
      two = sealSourceCredential(binding, payload);
    expect(one.iv).not.toBe(two.iv);
    expect(JSON.stringify(one)).not.toContain('synthetic');
    expect(openSourceCredential(binding, one)).toEqual(payload);
  });
  it('refuses ciphertext moved to another tenant, connection, provider or key', () => {
    config.SOURCE_CREDENTIAL_KEYS = JSON.stringify({ a: key(), b: key() });
    const sealed = sealSourceCredential(binding, { token: 'private' });
    for (const altered of [
      { ...binding, organizationId: binding.connectionId },
      { ...binding, connectionId: binding.organizationId },
      { ...binding, provider: 'square' as const },
    ])
      expect(() => openSourceCredential(altered, sealed)).toThrow('could not be authenticated');
    expect(() => openSourceCredential(binding, { ...sealed, keyId: 'b' })).toThrow(
      'could not be authenticated',
    );
    expect(() =>
      openSourceCredential(binding, {
        ...sealed,
        ciphertext: Buffer.from('tampered').toString('base64'),
      }),
    ).toThrow('could not be authenticated');
  });
  it('reads an old retained key and encrypts with the newly selected key', () => {
    config.SOURCE_CREDENTIAL_KEYS = JSON.stringify({ a: key(), b: key() });
    const old = sealSourceCredential(binding, { token: 'old' });
    config.SOURCE_CREDENTIAL_ACTIVE_KEY_ID = 'b';
    expect(openSourceCredential(binding, old)).toEqual({ token: 'old' });
    expect(sealSourceCredential(binding, { token: 'new' }).keyId).toBe('b');
  });
  it('fails closed without a dedicated valid key and does not echo secret input', () => {
    for (const value of ['', 'secret-invalid-json', JSON.stringify({ a: 'secret-short-key' })]) {
      config.SOURCE_CREDENTIAL_KEYS = value;
      expect(() => sealSourceCredential(binding, {})).toThrow(
        'Source credential protection is not configured',
      );
    }
    config.SOURCE_CREDENTIAL_KEYS = '{}';
    config.SOURCE_CREDENTIAL_ACTIVE_KEY_ID = 'constructor';
    expect(() => sealSourceCredential(binding, {})).toThrow(
      'Source credential protection is not configured',
    );
  });
});
