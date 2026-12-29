// POST /api/room-qr/parse — guest (no-login) version of /api/chat/parse.
// Requires a valid room-QR grant cookie; derives vertical from the grant.
import { type NextRequest } from 'next/server';
import { ok, fail, fromError } from '@/lib/api/respond';
import { assertAiCredit } from '@/lib/ai-credit/gate';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { getAnthropic, PRIMARY_MODEL } from '@/lib/claude/client';
import { recordAiUsage } from '@/lib/ai-credit/record';
import { buildChatParsePrompt } from '@/lib/claude/prompts';
import { parseItemsJson } from '@/lib/claude/parse-items-json';
import { chatParseSchema } from '@/lib/validation/schemas';
import { readGuestGrant } from '@/lib/room-qr/guest-auth';
import type { Vertical } from '@procuremate/shared-types';

export async function POST(req: NextRequest) {
  const csrf = assertSameOrigin(req);
  if (csrf) return csrf;

  const grant = await readGuestGrant(req);
  if (!grant) return fail('Scan the room code again to continue', 401, 'room_qr_no_grant');

  const limited = await checkRateLimit(rateLimiters.ai, `roomqr:parse:${grant.roomId}`);
  if (limited) return limited;

  const noCredit = await assertAiCredit(grant.orgId);

  if (noCredit) return noCredit;

  try {
    const body = chatParseSchema.parse(await req.json());
    const prompt = buildChatParsePrompt(grant.vertical as Vertical, body.message);
    const client = getAnthropic();
    const res = await client.messages.create({
      model: PRIMARY_MODEL,
      max_tokens: 1024,
      metadata: { user_id: 'web:room-qr-parse' },
      messages: [{ role: 'user', content: prompt }],
    });
    await recordAiUsage({
      orgId: grant.orgId,
      model: res.model,
      kind: 'chat',
      usage: res.usage,
    });

    const text = res.content.find((b) => b.type === 'text');
    if (text?.type !== 'text') return fail('Empty AI response', 502);
    return ok(parseItemsJson(text.text));
  } catch (err) {
    return fromError(err);
  }
}
