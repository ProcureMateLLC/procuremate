import type { NextRequest } from 'next/server';
import { isUuid } from '@/lib/api/is-uuid';
import { fail, fromError } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { updateVendor, deleteVendor } from '@/lib/vendor-universe/manage-http';

interface Context {
  params: Promise<{ id: string }>;
}
async function guard(request: NextRequest, context: Context) {
  if (!(await getSession())) return fail('Unauthorized', 401, 'unauthorized');
  const incompatible = requireMobileApiVersion(request);
  if (incompatible) return incompatible;
  const locked = await requireUnlockedWorkspace();
  if (locked) return locked;
  if (!isUuid((await context.params).id)) return fail('Supplier not found', 404, 'not_found');
  return null;
}
// Absolute assignments and an idempotent deletion; no additive stock mutation.
export async function PATCH(request: NextRequest, context: Context) {
  try {
    return (await guard(request, context)) ?? (await updateVendor(request, context));
  } catch (error) {
    return fromError(error);
  }
}
export async function DELETE(request: NextRequest, context: Context) {
  try {
    return (await guard(request, context)) ?? (await deleteVendor(request, context));
  } catch (error) {
    return fromError(error);
  }
}
