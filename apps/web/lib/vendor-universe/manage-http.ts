import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok, failInternal } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { hasCapability } from '@/lib/auth/capabilities';
import { buildVendorInsert } from '@/lib/vendor-universe/insert-vendor';
import {
  assertPatchNotEmpty,
  updateVendorRow,
  vendorPatchSchema,
  VendorUpdateError,
  VendorUpdateFault,
} from '@/lib/vendor-universe/update-vendor';

const createSchema = z.object({
  name: z.string().min(1).max(120),
  website: z.string().url().optional().nullable(),
  contact_email: z.string().email().optional().nullable(),
  notes: z.string().max(2000).optional().nullable(),
  trust_score: z.number().int().min(0).max(100).optional(),
  default_lead_days: z.number().int().min(0).max(90).optional(),
  is_default: z.boolean().optional(),
  // Vendor universe fields — managed by the savings engine / Mate AI
  tier: z
    .union([z.literal(1), z.literal(2), z.literal(3)])
    .optional()
    .nullable(),
  verify_before_ordering: z.boolean().optional(),
});

const listSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  q: z.string().trim().max(120).default(''),
});

export async function listVendors(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const parsed = listSchema.safeParse({
      limit: req.nextUrl.searchParams.get('limit') ?? undefined,
      offset: req.nextUrl.searchParams.get('offset') ?? undefined,
      q: req.nextUrl.searchParams.get('q') ?? undefined,
    });
    if (!parsed.success) return fromError(parsed.error);
    const { limit, offset, q } = parsed.data;

    const supabase = await createClient();
    let query = supabase
      .from('vendors')
      .select(
        'id, name, website, contact_email, notes, trust_score, default_lead_days, is_default, tier, verify_before_ordering, created_at',
        { count: 'exact' },
      )
      .eq('organization_id', session.organizationId);
    if (q) query = query.ilike('name', `%${q.replace(/[\\%_]/g, '\\$&')}%`);
    const { data, error, count } = await query
      .order('is_default', { ascending: false })
      .order('name', { ascending: true })
      .range(offset, offset + limit - 1);
    if (error) return failInternal(error);
    return ok({ items: data ?? [], total: count ?? 0, offset, limit });
  } catch (error) {
    return fromError(error);
  }
}

export async function createVendor(req: NextRequest, stableId?: string) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = createSchema.parse(await req.json());
    const supabase = await createClient();
    // §3.3/§3.4: vendor-universe edits require vendor.manage (owner/admin).
    if (!(await hasCapability(supabase, session.userId, 'vendor.manage'))) {
      return fail('You do not have permission to manage vendors', 403);
    }
    const { data, error } = await supabase
      .from('vendors')
      .insert({
        ...(stableId === undefined ? {} : { id: stableId }),
        ...buildVendorInsert({
          organizationId: session.organizationId,
          createdBy: session.userId,
          name: body.name,
          discoveredVia: 'manual',
          website: body.website ?? null,
          contactEmail: body.contact_email ?? null,
          notes: body.notes ?? null,
          tier: body.tier ?? null,
          trustScore: body.trust_score ?? 80,
          verifyBeforeOrdering: body.verify_before_ordering ?? false,
          defaultLeadDays: body.default_lead_days ?? 3,
          isDefault: body.is_default ?? false,
        }),
      })
      .select('id, name, trust_score, default_lead_days, is_default')
      .single();
    if (error) {
      if (error.code === '23505') {
        // The client-generated primary key makes creation and its retry guard one atomic INSERT.
        if (stableId !== undefined) {
          const { data: previous } = await supabase
            .from('vendors')
            .select(
              'id, name, website, contact_email, notes, trust_score, default_lead_days, is_default, tier, verify_before_ordering',
            )
            .eq('id', stableId)
            .eq('organization_id', session.organizationId)
            .maybeSingle();
          if (
            previous?.name === body.name &&
            previous.website === (body.website ?? null) &&
            previous.contact_email === (body.contact_email ?? null) &&
            previous.notes === (body.notes ?? null) &&
            previous.trust_score === (body.trust_score ?? 80) &&
            previous.default_lead_days === (body.default_lead_days ?? 3) &&
            previous.is_default === (body.is_default ?? false) &&
            previous.tier === (body.tier ?? null) &&
            previous.verify_before_ordering === (body.verify_before_ordering ?? false)
          ) {
            return ok(previous);
          }
        }
        return fail('A vendor with that name already exists, or this request has changed.', 409);
      }
      return failInternal(error);
    }
    return ok(data, { status: 201 });
  } catch (err) {
    return fromError(err);
  }
}

export async function updateVendor(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;

    const body = vendorPatchSchema.parse(await req.json());
    // Before the capability read, as it has always been: an empty patch is a
    // 400 whoever sends it.
    assertPatchNotEmpty(body);
    const supabase = await createClient();
    if (!(await hasCapability(supabase, session.userId, 'vendor.manage'))) {
      return fail('You do not have permission to manage vendors', 403);
    }
    // The write itself is lib/vendor-universe/update-vendor.ts, shared with
    // Argus's edit-vendor action so the two can never drift.
    const vendor = await updateVendorRow(supabase, session.organizationId, id, body);
    // The response shape the settings page has always read.
    return ok({
      id: vendor.id,
      name: vendor.name,
      trust_score: vendor.trust_score,
      default_lead_days: vendor.default_lead_days,
      is_default: vendor.is_default,
    });
  } catch (err) {
    if (err instanceof VendorUpdateError) return fail(err.message, 400);
    // The seam carries PostgREST's own error object, so this stays the 500 +
    // pg_code report it was when the query lived here.
    if (err instanceof VendorUpdateFault) return failInternal(err.dbError);
    return fromError(err);
  }
}

export async function deleteVendor(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;

    const supabase = await createClient();
    if (!(await hasCapability(supabase, session.userId, 'vendor.manage'))) {
      return fail('You do not have permission to manage vendors', 403);
    }
    const { error } = await supabase
      .from('vendors')
      .delete()
      .eq('id', id)
      .eq('organization_id', session.organizationId);
    if (error) {
      // 23503 = foreign_key_violation: recommendations, restock orders and the
      // Argus tables reference vendors with NO ACTION, so a vendor with history
      // is a user-facing "no", not a server fault.
      if (error.code === '23503') {
        return fail(
          "This vendor is on recommendations or orders and can't be removed.",
          409,
          'vendor_in_use',
        );
      }
      return failInternal(error);
    }
    return ok({ deleted: true });
  } catch (error) {
    return fromError(error);
  }
}
