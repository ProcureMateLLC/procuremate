import type { NextRequest } from 'next/server';
import { z } from 'zod';

import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

const bodySchema = z
  .object({ platform: z.literal('ios'), token: z.string().trim().min(16).max(4096) })
  .strict();

type DeviceTokenRpcClient = Readonly<{
  rpc: (
    name: 'register_device_token' | 'unregister_device_token',
    args: { p_platform: 'ios'; p_token: string },
  ) => PromiseLike<{ error: { message: string } | null }>;
}>;

export async function POST(request: NextRequest) {
  return mutateDeviceToken(request, 'register_device_token', { registered: true as const });
}

export async function DELETE(request: NextRequest) {
  return mutateDeviceToken(request, 'unregister_device_token', { unregistered: true as const });
}

async function mutateDeviceToken<Result>(
  request: NextRequest,
  rpcName: 'register_device_token' | 'unregister_device_token',
  result: Result,
) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = bodySchema.parse(await request.json());
    const client = (await createClient()) as unknown as DeviceTokenRpcClient;
    const { error } = await client.rpc(rpcName, {
      p_platform: body.platform,
      p_token: body.token,
    });
    if (error) throw new Error(error.message);
    return ok(result);
  } catch (error) {
    return fromError(error);
  }
}
