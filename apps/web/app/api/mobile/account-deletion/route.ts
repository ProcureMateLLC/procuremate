import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import {
  accountDeletionCommandSchema,
  loadAccountDeletion,
  parseAccountDeletionReceipt,
} from '@/lib/account/deletion';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { bearerToken, createClient } from '@/lib/supabase/server';
import { readVerifiedUser } from '@/lib/auth/verified-user';

export const dynamic = 'force-dynamic';

async function authenticate(request: Request) {
  const incompatible = requireMobileApiVersion(request);
  if (incompatible) return incompatible;
  const token = await bearerToken();
  if (!token) return fail('Sign in to manage your account', 401, 'unauthorized');
  const client = await createClient();
  const user = await readVerifiedUser(client, token);
  if (!user) return fail('Sign in to manage your account', 401, 'unauthorized');
  const limited = await checkRateLimit(rateLimiters.standard, user.id);
  if (limited) return limited;
  return { client, userId: user.id };
}

export async function GET(request: Request) {
  try {
    const auth = await authenticate(request);
    if (auth instanceof Response) return auth;
    if (process.env.ACCOUNT_DELETION_REQUESTS_ENABLED !== 'true') {
      return ok({ enabled: false, status: 'none', requestedAt: null });
    }
    return ok({ enabled: true, ...(await loadAccountDeletion(auth.client, auth.userId)) });
  } catch (error) {
    return fromError(error);
  }
}

export async function POST(request: Request) {
  try {
    const auth = await authenticate(request);
    if (auth instanceof Response) return auth;
    if (process.env.ACCOUNT_DELETION_REQUESTS_ENABLED !== 'true') {
      return fail(
        'Account deletion is not available yet. Please try again later.',
        503,
        'not_available',
      );
    }
    const command = accountDeletionCommandSchema.parse(await readBoundedJson(request, 1024));
    // Deliberately outside inventory capability, billing and organization gates:
    // trial expiry, removal from a team and incomplete onboarding cannot block it.
    const { data, error } = await auth.client.rpc('manage_own_account_deletion', {
      p_action: command.action,
      p_confirmation: command.action === 'request' ? command.confirmation : '',
    });
    if (error) return fromRpcError(error);
    return ok({ enabled: true, ...parseAccountDeletionReceipt(data) });
  } catch (error) {
    return fromError(error);
  }
}
