import { type NextRequest } from 'next/server';
import { after } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { FACILITY_TYPE_IDS, getFacilityType } from '@/lib/onboarding/facility-types';
import {
  commitOrgStructure,
  loadOnboardingRooms,
  type CommitResult,
} from '@/lib/onboarding/commit-load';
import { loadMobileOnboardingStatus } from '@/lib/mobile/onboarding-status-load';
import { parConfigFor } from '@/lib/par/coefficients';
import { VERTICAL_CONFIGS } from '@procuremate/shared-types';
import { deriveVendorUniverseConfig, runVendorDiscoveryAndSeed } from '@/lib/vendor-universe/seed';
import { logger } from '@/lib/logger';
import { getEnv } from '@/lib/env';
import { ensureStripeCustomer } from '@/lib/stripe/customer';
import { createTrialSubscription } from '@/lib/stripe/subscription';
import { sendEmail } from '@/lib/email/resend';
import { billingTrialWelcomeEmail } from '@/lib/email/templates';
import { formatBillingDate } from '@/lib/billing/format';
import { readVerifiedUser } from '@/lib/auth/verified-user';

export const dynamic = 'force-dynamic';

/**
 * Location Spec v1 §3.4 — the final confirmation of the redesigned onboarding.
 * The client sends the facility identity (type + name) from step 1 and the set of
 * selected location names from step 2. create_org_with_locations creates the
 * facility, owner membership, per-vertical settings AND every location in one
 * transaction and marks onboarding complete, so the user never reaches the
 * dashboard without at least one location (§3.1).
 *
 * After the org exists we seed vendor_universe_config and kick off an initial
 * vendor discovery run via after(), so the new org's vendor universe is populated
 * without blocking the dashboard redirect.
 */
const roomNameSchema = z.string().trim().min(1).max(120);

const buildingSchema = z.object({
  name: z.string().trim().min(1).max(120),
  rooms: z.array(roomNameSchema).min(1).max(50),
});

const confirmSchema = z
  .object({
    facilityName: z.string().trim().min(1).max(120),
    facilityTypeId: z.enum(FACILITY_TYPE_IDS),
    buildings: z.array(buildingSchema).min(1).max(20).optional(),
    /** Legacy flat shape — installed handheld versions still send this. */
    locationNames: z.array(roomNameSchema).min(1).max(50).optional(),
    // Optional par-engine input (Location System v2 §9): a typical daily activity
    // volume in the facility type's unit (residents, patients/day…). Omitted/blank →
    // par config is simply not seeded; the engine waits for it.
    dailyVolume: z.number().nonnegative().max(1_000_000).optional(),
  })
  .refine((body) => body.buildings !== undefined || body.locationNames !== undefined, {
    message: 'Provide buildings or locationNames',
    path: ['buildings'],
  });

export async function POST(req: NextRequest) {
  try {
    const supabase = await createClient();
    const user = await readVerifiedUser(supabase);
    if (!user) return fail('Unauthorized', 401);

    const limited = await checkRateLimit(rateLimiters.standard, user.id);
    if (limited) return limited;

    // An affiliated user — including staff, who have no admin-role check on
    // this route — must not be able to re-enter onboarding and mint more
    // buildings/rooms in their own org: create_org_with_locations REUSES the
    // org when users.organization_id is already set, so without this guard
    // any member could POST here repeatedly and create up to 20 unbilled
    // buildings with no audit trail. Reuses the same org-membership check the
    // mobile onboarding route already applies before delegating here, rather
    // than inventing a second status concept.
    const status = await loadMobileOnboardingStatus(supabase, {
      userId: user.id,
      email: user.email ?? '',
    });
    if (status.state === 'ready') {
      // Re-entrant confirm (a retry whose first response was lost, or an
      // already-onboarded caller): create nothing, and hand back the rooms
      // that already exist so the retry still reaches the item step. Read
      // through the caller's RLS client — it only ever sees its own org.
      return ok({
        organizationId: status.organizationId,
        failedBuildings: [],
        createdRooms: await loadOnboardingRooms(supabase, status.organizationId),
      });
    }

    const parsed = confirmSchema.parse(await req.json());
    const { facilityName, facilityTypeId, dailyVolume } = parsed;

    const facilityType = getFacilityType(facilityTypeId);
    if (!facilityType) return fail('Unknown facility type', 422, 'validation_error');

    const { vertical } = facilityType;
    const mode = VERTICAL_CONFIGS[vertical].defaultOptimizationMode;

    const buildings = parsed.buildings ?? [
      { name: 'Main building', rooms: parsed.locationNames ?? [] },
    ];

    let commitResult: CommitResult;
    try {
      commitResult = await commitOrgStructure(supabase, {
        facilityName,
        vertical,
        // Keep the user's specific facility type ("Assisted living", "Dental
        // practice", …) verbatim — the vertical column only carries the mapped enum.
        verticalSubtype: facilityType.label,
        optimizationMode: mode,
        buildings,
      });
    } catch (commitErr) {
      // commitOrgStructure only throws for the org-creation RPC itself failing
      // (every other partial failure is reported in `failed`, not thrown). That
      // RPC raises controlled, user-facing `invalid:`/`forbidden:` messages —
      // route them through fromRpcError for a real message instead of the
      // generic 500 fromError would give a plain Error. Restores (and improves
      // on) the pre-change behavior, which returned the RPC's message as a 400.
      return fromRpcError({
        message: commitErr instanceof Error ? commitErr.message : String(commitErr),
      });
    }
    const { organizationId: orgId, failed, createdRooms } = commitResult;

    // Seed vendor_universe_config so the refresh cron has something to work with,
    // then run an initial discovery pass in the background. We use the service-role
    // client because the new org's auth context is not yet attached to this
    // request's session (the user reloads after this returns).
    const seed = deriveVendorUniverseConfig(orgId, {
      vertical,
      primary_location: null,
      tax_status: null,
    });
    const service = createServiceRoleClient();

    // Persist the par-engine inputs (Location System v2 §9): the operation unit
    // for this facility type + the operator's daily volume. Service-role write
    // because the new org isn't attached to this request's session yet. Best-
    // effort — onboarding never fails on this.
    if (dailyVolume != null && dailyVolume > 0) {
      const parConfig = parConfigFor(facilityTypeId);
      const { error: parError } = await service
        .from('organizations')
        .update({ operation_unit: parConfig?.activityUnit ?? null, daily_volume: dailyVolume })
        .eq('id', orgId);
      if (parError) {
        logger.warn('par config seed failed', { orgId, error: parError.message });
      }
    }

    // Start the free trial: create the Stripe customer (idempotent) and a trialing
    // subscription with NO card required. Stripe owns the 30-day clock and pauses
    // the sub if no card is added by trial end. Swallow errors so onboarding never
    // fails on a Stripe API issue — the first billing action reconciles. Best-effort
    // welcome email confirms the trial + end date.
    if (process.env.STRIPE_SECRET_KEY) {
      try {
        const customerId = await ensureStripeCustomer(
          service,
          orgId,
          user.email ?? '',
          facilityName,
        );
        const { trialEnd } = await createTrialSubscription(service, {
          organizationId: orgId,
          customerId,
        });
        const appUrl = getEnv().NEXT_PUBLIC_APP_URL;
        if (appUrl && user.email) {
          const email = billingTrialWelcomeEmail({
            organizationName: facilityName,
            trialEndDate: formatBillingDate(trialEnd),
            appUrl,
          });
          await sendEmail({
            to: user.email,
            subject: email.subject,
            html: email.html,
            text: email.text,
          });
        }
      } catch (err) {
        logger.warn('Stripe trial setup failed; will retry on next billing action', {
          orgId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const { error: cfgError } = await service.from('vendor_universe_config').upsert(
      {
        organization_id: seed.organization_id,
        locations: seed.locations,
        what_they_buy: seed.what_they_buy,
        org_type: seed.org_type,
        tax_status: seed.tax_status,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'organization_id' },
    );
    if (cfgError) {
      logger.warn('vendor_universe_config seed failed', { orgId, error: cfgError.message });
    }

    after(async () => {
      try {
        if (!process.env.ANTHROPIC_API_KEY) return;
        const { inserted } = await runVendorDiscoveryAndSeed(service, seed, vertical);
        await service
          .from('vendor_universe_config')
          .update({ last_discovered_at: new Date().toISOString() })
          .eq('organization_id', orgId);
        logger.warn('initial vendor discovery complete', { orgId, inserted });
      } catch (err) {
        logger.error('initial vendor discovery failed', {
          orgId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    return ok({ organizationId: orgId, failedBuildings: failed, createdRooms });
  } catch (err) {
    return fromError(err);
  }
}
