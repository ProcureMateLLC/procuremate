import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { inventoryAdjustSchema } from '@/lib/validation/schemas';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { isUuid } from '@/lib/api/is-uuid';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { applyInventoryChange } from '@/lib/inventory/writes';

export const dynamic = 'force-dynamic'; // hard-limit #9: never cache inventory

const INT4_MIN = -2_147_483_648;
const INT4_MAX = 2_147_483_647;
const mobileSafeAdjustSchema = inventoryAdjustSchema.extend({
  delta: z
    .number()
    .int()
    .min(INT4_MIN)
    .max(INT4_MAX)
    .refine((value) => value !== 0, 'delta must be non-zero'),
});

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const { id } = await params;
    if (!isUuid(id)) return fail('Inventory item not found', 404);

    let body: z.infer<typeof mobileSafeAdjustSchema>;
    try {
      body = mobileSafeAdjustSchema.parse(await req.json());
    } catch (err) {
      return fromError(err);
    }

    try {
      const supabase = await createClient();
      const changeId = await applyInventoryChange(supabase, {
        itemId: id,
        delta: body.delta,
        source: body.source,
        proof: { kind: 'user_stated' },
      });
      return ok({ change_id: changeId });
    } catch (err) {
      return err instanceof Error ? fromRpcError(err) : fromError(err);
    }
  } catch (error) {
    return fromError(error);
  }
}
