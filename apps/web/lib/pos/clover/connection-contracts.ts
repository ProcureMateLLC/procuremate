import { z } from 'zod';
import { cloverEnvironment, cloverId } from './contracts';

export const CLOVER_CALLBACK_PATH = '/api/pos/clover/callback';
export const cloverAuthorizationOrigins = {
  sandbox: 'https://sandbox.dev.clover.com',
  north_america: 'https://www.clover.com',
  europe: 'https://www.eu.clover.com',
  latin_america: 'https://www.la.clover.com',
} as const;
export const cloverConsentSchema = z.strictObject({
  version: z.literal('clover-consent-v1'),
  environment: cloverEnvironment,
  historyDays: z.union([z.literal(0), z.literal(30), z.literal(90)]),
  ownAnalytics: z.literal(true),
  sourceRights: z.literal(true),
  acknowledged: z.literal(true),
});
export type CloverConsent = z.infer<typeof cloverConsentSchema>;
export interface CloverConfig {
  clientId: string;
  clientSecret: string;
  environment: CloverConsent['environment'];
  appOrigin: string;
}
export class CloverConnectionError extends Error {
  constructor(
    readonly code:
      'not_configured' | 'invalid_state' | 'denied' | 'forbidden' | 'conflict' | 'unavailable',
  ) {
    super(code);
  }
}
export const cloverConnectionsSchema = z.array(
  z.strictObject({
    id: z.uuid(),
    merchantId: cloverId,
    environment: cloverEnvironment,
    status: z.enum([
      'pending',
      'active',
      'paused',
      'needs_reauth',
      'revocation_pending',
      'disconnected',
    ]),
    lastSuccessAt: z.string().nullable(),
    nextPollAt: z.string().nullable(),
    error: z
      .enum([
        'provider_unavailable',
        'invalid_source',
        'needs_reauth',
        'retry_exhausted',
        'revocation_failed',
      ])
      .nullable(),
    pending: z.number().int().nonnegative(),
    review: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }),
);
