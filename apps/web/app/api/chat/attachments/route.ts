import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { fail, fromError } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { uploadChatAttachment } from '@/lib/chat/attachment-upload';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    return await uploadChatAttachment(req, session);
  } catch (error) {
    return fromError(error);
  }
}
