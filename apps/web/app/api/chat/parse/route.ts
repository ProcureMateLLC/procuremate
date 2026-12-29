// POST /api/chat/parse — parse a free-text "what did you get?" message into
// {name, quantity, unit} rows for the add-item sheet's "Describe it" flow
// (components/inventory/add-item-sheet.tsx). NOT the chat panel — that posts to
// /api/chat/turn. This route and /api/chat/confirm back the add-item sheet.
import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { getAnthropic, PRIMARY_MODEL } from '@/lib/claude/client';
import { recordAiUsage } from '@/lib/ai-credit/record';
import { buildChatParsePrompt } from '@/lib/claude/prompts';
import { parseItemsJson } from '@/lib/claude/parse-items-json';
import { chatParseSchema } from '@/lib/validation/schemas';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertAiCredit } from '@/lib/ai-credit/gate';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const limited = await checkRateLimit(rateLimiters.ai, session.userId);
    if (limited) return limited;

    const noCredit = await assertAiCredit(session.organizationId);

    if (noCredit) return noCredit;

    const body = chatParseSchema.parse(await req.json());
    const prompt = buildChatParsePrompt(session.vertical, body.message);
    const client = getAnthropic();
    const res = await client.messages.create({
      model: PRIMARY_MODEL,
      max_tokens: 1024,
      messages: [{ role: 'user', content: prompt }],
    });
    await recordAiUsage({
      orgId: session.organizationId,
      model: res.model,
      kind: 'chat',
      usage: res.usage,
    });

    const text = res.content.find((b) => b.type === 'text');
    if (text?.type !== 'text') return fail('Empty AI response', 502);
    const parsed = parseItemsJson(text.text);
    return ok(parsed);
  } catch (err) {
    return fromError(err);
  }
}
