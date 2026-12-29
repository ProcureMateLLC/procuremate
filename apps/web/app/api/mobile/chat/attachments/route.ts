import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { fail, fromError } from '@/lib/api/respond';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { uploadChatAttachment } from '@/lib/chat/attachment-upload';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    return await uploadChatAttachment(request, session);
  } catch (error) {
    return fromError(error);
  }
}
