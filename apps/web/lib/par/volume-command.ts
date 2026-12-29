/**
 * Recording the facility's usage volume — the one seam behind POST /api/par/volume
 * and Argus's record-usage-volume action, so the two surfaces cannot store
 * different things from the same answer.
 *
 * PM-432: the operator gives one number in whatever unit they actually track
 * (90 residents, 1,200 meals a month); `normalizeVolume` reduces it to the daily
 * activity rate the coefficient library multiplies, and their own phrasing is
 * kept for display. The legacy `{ dailyVolume }` shape is already that rate, so
 * it skips straight to the facility type's generic unit.
 *
 * `organizations` deliberately has no self-update RLS policy, so the write goes
 * through the service-role client — AFTER the caller's own role check, and
 * scoped to an `orgId` the caller fills from the session. The org id is never
 * accepted from client input, and the read that resolves the facility type runs
 * on the caller's RLS client, so a caller who cannot see the org never reaches
 * the write.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { normalizeVolume, type NormalizedVolume, type VolumeInput } from '@/lib/onboarding/volume';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { parConfigFor, type FacilityParConfig } from './coefficients';
import { facilityTypeIdFor } from './seed-pars-load';

/** The operator's own unit, or the legacy pre-normalized daily rate. */
export type UsageVolumeInput = VolumeInput | { dailyVolume: number };

/**
 * A refusal authored for a person, with the HTTP status the route has always
 * answered it with. Only one today: the org row is invisible to the caller.
 */
export class VolumeCommandError extends Error {
  constructor(
    message: string,
    readonly status: 404,
  ) {
    super(message);
    this.name = 'VolumeCommandError';
  }
}

/**
 * The volume already on file, for a surface that is about to replace it. The
 * rate is stored per day and the unit keeps the operator's phrase, period
 * included (1200 meals a month is kept as 40 with 'meals per month'), so a
 * surface must not append its own period to the unit.
 * Null when the org has never recorded one.
 */
export async function loadCurrentVolume(
  sb: SupabaseClient<Database>,
  orgId: string,
): Promise<{ dailyVolume: number; unit: string | null } | null> {
  const { data, error } = await sb
    .from('organizations')
    .select('daily_volume, operation_unit')
    .eq('id', orgId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const daily = data?.daily_volume;
  if (daily === null || daily === undefined) return null;
  return { dailyVolume: Number(daily), unit: data?.operation_unit ?? null };
}

/**
 * The org's par config — its activity unit, prompt and coefficients — recovered
 * from the facility-type label onboarding stored. An unrecognized subtype
 * resolves to the generic 'other' config rather than failing: seeding a
 * ballpark beats seeding nothing.
 */
export async function loadFacilityParConfig(
  sb: SupabaseClient<Database>,
  orgId: string,
): Promise<FacilityParConfig> {
  const { data: org, error } = await sb
    .from('organizations')
    .select('vertical, vertical_subtype')
    .eq('id', orgId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!org) throw new VolumeCommandError('Organization not found', 404);
  const facilityTypeId = facilityTypeIdFor(org.vertical_subtype ?? null, org.vertical ?? null);
  return parConfigFor(facilityTypeId) ?? parConfigFor('other')!;
}

/** Store the facility's daily activity rate plus the unit it was given in. */
export async function recordUsageVolume(
  sb: SupabaseClient<Database>,
  orgId: string,
  input: UsageVolumeInput,
): Promise<NormalizedVolume> {
  const config = await loadFacilityParConfig(sb, orgId);
  const normalized =
    'value' in input
      ? normalizeVolume(input)
      : { dailyVolume: input.dailyVolume, operationUnit: config.activityUnit };

  const service = createServiceRoleClient();
  const { error } = await service
    .from('organizations')
    .update({
      daily_volume: normalized.dailyVolume,
      operation_unit: normalized.operationUnit,
    })
    .eq('id', orgId);
  if (error) throw new Error(error.message);

  return normalized;
}
