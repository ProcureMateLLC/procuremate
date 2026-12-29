import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { POST as startCheckout } from '@/app/api/stripe/checkout/route';
import { fail, fromError } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { AUTO_RENEWAL_DISCLOSURE_VERSION } from '@/lib/billing/disclosure';
import { PLAN_IDS } from '@/lib/billing/pricing';

export async function POST(request: NextRequest) {
  try {
    if (!(await getSession())) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    z.object({
      mode: z.literal('hosted'),
      acceptedDisclosure: z.literal(true),
      disclosureVersion: z.literal(AUTO_RENEWAL_DISCLOSURE_VERSION),
      plan: z.enum(PLAN_IDS),
      extraCameras: z.number().int().min(0).max(999),
    })
      .strict()
      .parse(await request.clone().json());
    return startCheckout(request);
  } catch (error) {
    return fromError(error);
  }
}
