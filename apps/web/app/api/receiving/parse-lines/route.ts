// Turn a free-text delivery description ("3 cases gloves, 2 boxes masks") into
// draft line items for the check-in picker. Wraps the existing invoice text
// extractor — no new prompt, no change to shared lib/claude helpers.
import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertAiCredit } from '@/lib/ai-credit/gate';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { extractReceivingDraftFromText } from '@/lib/claude/invoice-extraction';
import { InvoiceReviewRequired } from '@/lib/invoices/invoice-document';
import { extractionToDeliveryLines } from '@/lib/receiving/stock-delivery';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ text: z.string().min(2).max(4000) });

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
    if (session.role === 'staff') return fail('Forbidden', 403);

    const { text } = bodySchema.parse(await req.json());
    const extraction = await extractReceivingDraftFromText(text, { orgId: session.organizationId });
    return ok({ lines: extractionToDeliveryLines(extraction.lines) });
  } catch (err) {
    if (err instanceof InvoiceReviewRequired)
      return fail(err.message, 422, 'invoice_review_required');
    return fromError(err);
  }
}
