import { z } from 'zod';
import { assertQuantity } from '@procuremate/shared-types';

export const AUTOMATIC_POLICY_VERSION = 'automatic-policy-v1';
const text = z.string().trim().min(1).max(200);
export const policyQuantity = z.string().refine((v) => {
  try {
    assertQuantity(v);
    return true;
  } catch {
    return false;
  }
}, 'Use an exact nonnegative quantity');
export const policyMinor = z.string().regex(/^(?:0|[1-9]\d{0,37})$/);
const positiveMinor = z.string().regex(/^[1-9]\d{0,37}$/);
export const scaledPolicyQuantity = (v: string) => {
  const [whole, fraction = ''] = assertQuantity(v).split('.');
  return BigInt(`${whole}${fraction.padEnd(18, '0')}`);
};
export function policyQuantityFromScale(v: bigint) {
  const s = v.toString().padStart(19, '0');
  return assertQuantity(`${s.slice(0, -18)}.${s.slice(-18)}`.replace(/0+$/, '').replace(/\.$/, ''));
}
export const automaticRuleSchema = z
  .strictObject({
    inventoryItemId: z.uuid(),
    productId: z.uuid(),
    roomId: z.uuid(),
    variant: text,
    baseUnit: text,
    condition: z.enum(['new', 'used', 'refurbished']),
    thresholdUnits: policyQuantity,
    targetUnits: policyQuantity,
    maxPacks: positiveMinor,
    allowedSellerIds: z.array(text).min(1).max(25),
    payerConnectionId: z.uuid(),
    destinationId: z.uuid(),
  })
  .refine((r) => {
    try {
      return scaledPolicyQuantity(r.targetUnits) > scaledPolicyQuantity(r.thresholdUnits);
    } catch {
      return false;
    }
  }, 'Target must exceed threshold');

/** One shared org budget; no per-rule budget buckets that multiply authorization. */
export const automaticPolicyConfigSchema = z
  .strictObject({
    version: z.literal(AUTOMATIC_POLICY_VERSION),
    currency: z.string().regex(/^[A-Z]{3}$/),
    exponent: z.number().int().min(0).max(18),
    perOrderLimitMinor: positiveMinor,
    periodLimitMinor: positiveMinor,
    timezone: text.refine((v) => {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: v }).format(0);
        return true;
      } catch {
        return false;
      }
    }, 'Use an IANA time zone'),
    reset: z.enum(['calendar_day', 'calendar_month']),
    maxOrdersPerPeriod: z.number().int().min(1).max(10000),
    cooldownSeconds: z.number().int().min(0).max(31536000),
    maxStockAgeSeconds: z.number().int().min(1).max(2592000),
    maxQuoteAgeSeconds: z.number().int().min(1).max(86400),
    maxAuthorityAgeSeconds: z.number().int().min(1).max(3600),
    maxExposureAgeSeconds: z.number().int().min(1).max(3600),
    rules: z.array(automaticRuleSchema).min(1).max(50),
  })
  .superRefine((c, ctx) => {
    if (
      policyMinor.safeParse(c.perOrderLimitMinor).success &&
      policyMinor.safeParse(c.periodLimitMinor).success &&
      BigInt(c.perOrderLimitMinor) > BigInt(c.periodLimitMinor)
    )
      ctx.addIssue({ code: 'custom', message: 'Per-order limit exceeds shared period limit' });
    const keys = c.rules.map((r) => `${r.roomId}/${r.productId}`);
    if (new Set(keys).size !== keys.length)
      ctx.addIssue({ code: 'custom', message: 'Only one rule per exact product and stock pool' });
  });

export const automaticPolicySchema = z.strictObject({
  organizationId: z.uuid(),
  revision: z.number().int().positive().max(2147483647),
  mode: z.enum(['off', 'recommend', 'automatic']),
  config: automaticPolicyConfigSchema,
  updatedBy: z.uuid().nullable(),
  updatedAt: z.iso.datetime({ offset: true }),
  authorizedBy: z.uuid().nullable(),
  authorizedAt: z.iso.datetime({ offset: true }).nullable(),
  /** DB-generated binding to current product/pool, account and address. Never a credential. */
  bindings: z.record(z.uuid(), z.string().regex(/^[a-f0-9]{64}$/)),
});
export type AutomaticPolicy = z.infer<typeof automaticPolicySchema>;
export type AutomaticPolicyConfig = z.infer<typeof automaticPolicyConfigSchema>;
export type AutomaticRule = z.infer<typeof automaticRuleSchema>;

export const automaticPolicyCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('save'),
    expectedRevision: z.number().int().min(0),
    config: automaticPolicyConfigSchema,
  }),
  z.strictObject({
    action: z.literal('enable'),
    expectedRevision: z.number().int().positive(),
    mode: z.enum(['recommend', 'automatic']),
    consent: z.literal(true),
  }),
  z.strictObject({ action: z.literal('pause'), expectedRevision: z.number().int().positive() }),
]);

/** Calendar boundaries, including DST, use the operator's chosen zone, never the server zone.
 * The executor must carry old/unknown exposure across policy edits; this is not a reset action. */
export function automaticPolicyPeriodKey(
  organizationId: string,
  config: AutomaticPolicyConfig,
  asOf: string,
) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: config.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(asOf));
  const value = (type: string) => parts.find((p) => p.type === type)!.value;
  const period = `${value('year')}-${value('month')}${config.reset === 'calendar_day' ? `-${value('day')}` : ''}`;
  return JSON.stringify([
    organizationId,
    config.currency,
    config.exponent,
    config.timezone,
    config.reset,
    period,
  ]);
}
