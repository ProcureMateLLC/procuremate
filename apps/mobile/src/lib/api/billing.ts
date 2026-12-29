import { z } from 'zod';
import { apiRequest } from './client';

export const billingSchema = z.object({
  status: z.enum(['trialing', 'active', 'past_due', 'canceled', 'locked']),
  trialEndsAt: z.string(),
  locationCount: z.number().int().nonnegative(),
  monthlyUsd: z.number().nonnegative(),
  hasPaymentMethod: z.boolean(),
  action: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('portal'), label: z.string() }),
    z.object({ kind: z.literal('checkout'), label: z.string(), secondaryPortal: z.boolean() }),
  ]),
  terms: z.array(z.object({ label: z.string(), detail: z.string() })),
  details: z
    .object({
      plan: z.enum(['starter', 'pro']),
      planName: z.string().min(1),
      includedCameras: z.number().int().nonnegative(),
      extraCameras: z.number().int().nonnegative(),
      portalAvailable: z.boolean(),
      planChangeAllowed: z.boolean(),
      planChangeBlockedReason: z.string().nullable(),
      disclosureVersion: z.string().min(1),
    })
    .strict()
    .optional(),
});
export type Billing = z.infer<typeof billingSchema>;
export function loadBilling({ signal }: { signal?: AbortSignal } = {}) {
  return apiRequest('/api/mobile/billing?details=1', billingSchema, { signal });
}
export async function createBillingSession(
  kind: 'portal' | 'checkout',
  details?: Billing['details'],
) {
  if (kind === 'checkout' && !details) {
    throw new Error(
      'Refresh billing to load the current plan and payment terms before continuing.',
    );
  }
  return apiRequest(`/api/mobile/billing/${kind}`, z.object({ url: z.string().url() }), {
    method: 'POST',
    body:
      kind === 'checkout' && details
        ? {
            mode: 'hosted',
            acceptedDisclosure: true,
            plan: details.plan,
            extraCameras: details.extraCameras,
            disclosureVersion: details.disclosureVersion,
          }
        : {},
  });
}
