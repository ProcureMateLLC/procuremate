import {
  ALL_VERTICALS,
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type Vertical,
} from '@procuremate/shared-types';
import { z } from 'zod';

import { apiRequest } from './client';

const userSchema = z
  .object({
    id: z.string().min(1),
    email: z.string().email(),
    displayName: z.string().min(1).optional(),
  })
  .strict();
const capabilitiesSchema = z
  .object({
    review_decision: z.boolean().default(false),
    atomic_scan_commit: z.boolean().default(false),
    atomic_receiving: z.boolean().default(false),
    push_ios: z.boolean().default(false),
    request_actions: z.boolean().default(false),
    internal_transfer: z.boolean().default(false),
    web_handoff: z.boolean().default(false),
    invoice_approval: z.boolean().default(false),
    onboarding_capture: z.boolean().default(false),
    item_edit: z.boolean().default(false),
  })
  .strict();
const baseSchema = z
  .object({
    apiVersion: z.literal(MOBILE_API_VERSION),
    user: userSchema,
    capabilities: capabilitiesSchema.default({
      review_decision: false,
      atomic_scan_commit: false,
      atomic_receiving: false,
      push_ios: false,
      request_actions: false,
      internal_transfer: false,
      web_handoff: false,
      invoice_approval: false,
      onboarding_capture: false,
      item_edit: false,
    }),
    unreadNotifications: z.number().int().nonnegative(),
    serverTime: z.string().datetime(),
  })
  .strict();
const verticalSchema = z.custom<Vertical>(
  (value) => typeof value === 'string' && ALL_VERTICALS.includes(value as Vertical),
  'Unknown vertical',
);

const readySchema = baseSchema
  .extend({
    organization: z
      .object({
        id: z.string().min(1),
        name: z.string().min(1),
        vertical: verticalSchema,
      })
      .strict(),
    role: z.enum(['owner', 'manager', 'staff']),
    onboarding: z.object({ state: z.literal('ready'), organizationId: z.string().min(1) }).strict(),
  })
  .strict();
const onboardingSchema = baseSchema
  .extend({
    organization: z.null(),
    role: z.null(),
    onboarding: z.object({ state: z.literal('needs_onboarding'), user: userSchema }).strict(),
  })
  .strict();

export const mobileBootstrapSchema: z.ZodType<MobileBootstrap> = z
  .union([readySchema, onboardingSchema])
  .superRefine((bootstrap, context) => {
    if (
      bootstrap.organization !== null &&
      bootstrap.organization.id !== bootstrap.onboarding.organizationId
    ) {
      context.addIssue({ code: 'custom', message: 'Onboarding organization does not match' });
    }
    if (bootstrap.organization === null && bootstrap.user.id !== bootstrap.onboarding.user.id) {
      context.addIssue({ code: 'custom', message: 'Onboarding user does not match' });
    }
  });

export function loadBootstrap(): Promise<MobileBootstrap> {
  return apiRequest('/api/mobile/bootstrap', mobileBootstrapSchema);
}
