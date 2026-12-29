import { z } from 'zod';
import { squareBindingSchema, squareId, squareScopes } from './contracts';

export const SQUARE_CALLBACK_PATH = '/api/pos/square/callback';
export const squareReadScopes = squareScopes.options;
export const squareConsentSchema = z.strictObject({
  version: z.literal('square-consent-v1'),
  environment: squareBindingSchema.shape.environment,
  locationIds: squareBindingSchema.shape.locationIds,
  historyDays: z.union([z.literal(0), z.literal(30), z.literal(90)]),
  ownAnalytics: z.literal(true),
  sourceRights: z.literal(true),
  acknowledged: z.literal(true),
});
export type SquareConsent = z.infer<typeof squareConsentSchema>;
export interface SquareConfig {
  clientId: string;
  clientSecret: string;
  environment: SquareConsent['environment'];
  appOrigin: string;
}
export class SquareConnectionError extends Error {
  constructor(
    readonly code:
      'not_configured' | 'invalid_state' | 'denied' | 'forbidden' | 'conflict' | 'unavailable',
  ) {
    super(code);
  }
}
export const squareConnectionsSchema = z.array(
  z.strictObject({
    id: z.uuid(),
    merchantId: squareId,
    environment: squareConsentSchema.shape.environment,
    locationIds: squareConsentSchema.shape.locationIds,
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
