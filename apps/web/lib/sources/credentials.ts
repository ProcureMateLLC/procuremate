import 'server-only';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { getEnv } from '@/lib/env';

const bindingSchema = z.strictObject({
  organizationId: z.uuid(),
  connectionId: z.uuid(),
  provider: z.enum(['gmail', 'clover', 'square']),
});
export type CredentialBinding = z.infer<typeof bindingSchema>;
export const credentialEnvelopeSchema = z.strictObject({
  version: z.literal('source-aes256gcm-v1'),
  keyId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  iv: z.string().regex(/^[A-Za-z0-9+/]{16}$/),
  tag: z.string().regex(/^[A-Za-z0-9+/]{22}==$/),
  ciphertext: z
    .string()
    .min(4)
    .max(65536)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
export type CredentialEnvelope = z.infer<typeof credentialEnvelopeSchema>;
const keyringSchema = z.record(
  z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
);

function configuredKeys() {
  try {
    const env = getEnv();
    const keys = keyringSchema.parse(JSON.parse(env.SOURCE_CREDENTIAL_KEYS ?? 'null'));
    const active = env.SOURCE_CREDENTIAL_ACTIVE_KEY_ID;
    if (!active || !Object.hasOwn(keys, active) || !keys[active] || Object.keys(keys).length > 10)
      throw new Error('Missing active key');
    for (const key of Object.values(keys))
      if (
        Buffer.from(key, 'base64').length !== 32 ||
        Buffer.from(key, 'base64').toString('base64') !== key
      )
        throw new Error('Invalid key');
    return { keys, active };
  } catch {
    // Never include configuration, keys or parsing input in an exception/log.
    throw new Error('Source credential protection is not configured');
  }
}

export function requireSourceCredentialConfiguration() {
  configuredKeys();
}

function aad(binding: CredentialBinding, keyId: string) {
  const b = bindingSchema.parse(binding);
  return Buffer.from(
    JSON.stringify(['source-aes256gcm-v1', keyId, b.organizationId, b.connectionId, b.provider]),
  );
}

export function sealSourceCredential(
  binding: CredentialBinding,
  payload: unknown,
): CredentialEnvelope {
  const { keys, active } = configuredKeys();
  const text = JSON.stringify(payload);
  if (!text || Buffer.byteLength(text) > 49152) throw new Error('Invalid source credential size');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(keys[active]!, 'base64'), iv);
  cipher.setAAD(aad(binding, active));
  const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return {
    version: 'source-aes256gcm-v1',
    keyId: active,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

export function openSourceCredential(binding: CredentialBinding, value: unknown): unknown {
  const { keys } = configuredKeys();
  try {
    const e = credentialEnvelopeSchema.parse(value);
    const key = Object.hasOwn(keys, e.keyId) ? keys[e.keyId] : undefined;
    if (!key) throw new Error('Unknown key');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      Buffer.from(key, 'base64'),
      Buffer.from(e.iv, 'base64'),
      { authTagLength: 16 },
    );
    decipher.setAAD(aad(binding, e.keyId));
    decipher.setAuthTag(Buffer.from(e.tag, 'base64'));
    const text = Buffer.concat([
      decipher.update(Buffer.from(e.ciphertext, 'base64')),
      decipher.final(),
    ]);
    return JSON.parse(text.toString('utf8')) as unknown;
  } catch {
    throw new Error('Source credential could not be authenticated');
  }
}
