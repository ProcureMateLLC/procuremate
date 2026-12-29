import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@procuremate/shared-types';
import { fail, fromRpcError } from '@/lib/api/respond';
import { resolveUpload } from '@/lib/uploads/server';
import { hasCapability } from '@/lib/auth/capabilities';
import { financialTargetKind, financialTargetsSchema } from './purchase-review-financial';
import {
  buildReviewPosting,
  PurchaseReviewProblem,
  validateShipmentReview,
} from './purchase-review-posting';
import {
  reviewContextSchema,
  reviewDraftSchema,
  reviewDocument,
  reviewListSchema,
  reviewRequestSchema,
} from './purchase-review';

const querySchema = z.strictObject({
  id: z.uuid().optional(),
  after: z.uuid().optional(),
  query: z.string().max(100).optional(),
  targetKind: financialTargetKind.optional(),
  targetIds: z
    .string()
    .max(4000)
    .transform((value) => value.split(','))
    .pipe(z.array(z.uuid()).min(1).max(100))
    .optional(),
});
export async function loadPurchaseReview(sb: SupabaseClient<Database>, input: unknown) {
  const query = querySchema.parse(input);
  if (query.targetIds && (!query.targetKind || query.after || query.query))
    throw new z.ZodError([
      {
        code: 'custom',
        path: ['targetIds'],
        message: 'Use exact target IDs without search or pagination.',
      },
    ]);
  if (query.targetKind) {
    const id = z.uuid().parse(query.id);
    const { data, error } = await sb.rpc('load_purchase_review_targets_v1', {
      p_review: id,
      p_kind: query.targetKind,
      p_query: query.query ?? '',
      p_after: query.after,
      ...(query.targetIds ? { p_ids: query.targetIds } : {}),
    });
    if (error) return { ok: false as const, response: fromRpcError(error) };
    return { ok: true as const, data: financialTargetsSchema.parse(data) };
  }
  const { data, error } = await sb.rpc('load_invoice_capture_v2', {
    p_id: query.id,
    p_after: query.after,
    p_query: query.query ?? '',
  });
  if (error) return { ok: false as const, response: fromRpcError(error) };
  // A malformed server response is an internal failure, not client validation.
  const parsed = query.id ? reviewContextSchema.safeParse(data) : reviewListSchema.safeParse(data);
  if (!parsed.success) throw new Error('Invalid purchase review response');
  if ('draft' in parsed.data) {
    const ids = [
      ...new Set(
        parsed.data.draft.choices.flatMap((entry) =>
          entry.financialEventId ? [entry.financialEventId] : [],
        ),
      ),
    ];
    if (ids.length) {
      const result = await sb.rpc('load_purchase_review_targets_v1', {
        p_review: parsed.data.draft.id,
        p_ids: ids,
      });
      if (result.error) return { ok: false as const, response: fromRpcError(result.error) };
      return {
        ok: true as const,
        data: {
          ...parsed.data,
          financialTargets: financialTargetsSchema.parse(result.data).targets,
        },
      };
    }
  }
  return { ok: true as const, data: parsed.data };
}

async function readSource(organizationId: string, path: string) {
  return resolveUpload(
    new Request('https://local.invalid/invoice-review', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ upload_key: path }),
    }),
    { resource: 'invoice', orgId: organizationId },
  );
}

export async function writePurchaseReview(
  sb: SupabaseClient<Database>,
  organizationId: string,
  userId: string,
  raw: unknown,
) {
  const input = reviewRequestSchema.parse(raw);
  if (!(await hasCapability(sb, userId, 'invoice.confirm')))
    return {
      ok: false as const,
      response: fail('Purchase review permission required', 403, 'capability'),
    };
  const payload: Record<string, unknown> = { ...input };
  if (input.action === 'personalization') {
    const { data, error } = await sb.rpc('set_purchase_review_personalization_v1', {
      p_review: input.id,
      p_enabled: input.enabled,
      p_expected: input.expectedEnabled,
      p_request: input.requestId,
    });
    if (error) return { ok: false as const, response: fromRpcError(error) };
    const saved = reviewDraftSchema.parse(data);
    if (saved.id !== input.id) throw new Error('Invalid saved recommendation permission');
    return { ok: true as const, data: saved };
  }
  if ('document' in input) payload.document = reviewDocument(input.document);
  if (input.action === 'create') {
    const source = await readSource(organizationId, input.sourcePath);
    if (!source.ok) return source;
    payload.sourceHash = createHash('sha256').update(source.upload.bytes).digest('hex');
  }
  if (input.action === 'confirm') {
    const { data, error } = await sb.rpc('load_invoice_capture_v2', {
      p_id: input.id,
      p_products: input.choices.flatMap((entry) =>
        entry.inventoryItemId ? [entry.inventoryItemId] : [],
      ),
    });
    if (error) return { ok: false as const, response: fromRpcError(error) };
    const parsed = reviewContextSchema.safeParse(data);
    if (!parsed.success) throw new Error('Invalid purchase review context');
    const context = parsed.data;
    const source = await readSource(organizationId, context.draft.sourcePath);
    if (!source.ok) return source;
    payload.sourceHash = createHash('sha256').update(source.upload.bytes).digest('hex');
    if (payload.sourceHash !== context.draft.sourceHash)
      return {
        ok: false as const,
        response: fail(
          'The source file changed. Upload it again before confirming.',
          409,
          'conflict',
        ),
      };
    try {
      const ids = [
        ...new Set(
          input.choices.flatMap((entry) =>
            entry.financialEventId ? [entry.financialEventId] : [],
          ),
        ),
      ];
      let targets = context.financialTargets ?? [];
      if (ids.length) {
        const result = await sb.rpc('load_purchase_review_targets_v1', {
          p_review: input.id,
          p_ids: ids,
        });
        if (result.error) return { ok: false as const, response: fromRpcError(result.error) };
        targets = financialTargetsSchema.parse(result.data).targets;
      }
      if ((input.purpose ?? context.draft.purpose) === 'shipment')
        validateShipmentReview(context, input, targets);
      else payload.confirmation = buildReviewPosting(context, input, targets);
    } catch (error) {
      if (error instanceof PurchaseReviewProblem)
        return { ok: false as const, response: fail(error.message, 422, 'review_required') };
      throw error;
    }
    // Financial decisions carry the versioned P05 command; shipment links carry no financial command.
    delete payload.distinctPurchase;
  }
  const { data, error } = await sb.rpc('write_invoice_capture_v2', { p_input: payload as Json });
  if (error) return { ok: false as const, response: fromRpcError(error) };
  const parsed = reviewDraftSchema.safeParse(data);
  if (!parsed.success || parsed.data.id !== input.id)
    throw new Error('Invalid saved review receipt');
  return { ok: true as const, data: parsed.data };
}

export async function loadPurchaseReviewSource(
  sb: SupabaseClient<Database>,
  organizationId: string,
  id: string,
) {
  const result = await loadPurchaseReview(sb, { id });
  if (!result.ok) return result.response;
  const { draft } = reviewContextSchema.parse(result.data);
  const source = await readSource(organizationId, draft.sourcePath);
  if (!source.ok) return source.response;
  const bytes = source.upload.bytes;
  if (createHash('sha256').update(bytes).digest('hex') !== draft.sourceHash)
    return fail('The original source file changed. Upload it again.', 409, 'conflict');
  // Never serve uploaded HTML/SVG or a claimed MIME as same-origin active content.
  const mime =
    bytes.subarray(0, 5).toString() === '%PDF-'
      ? 'application/pdf'
      : bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        ? 'image/png'
        : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
          ? 'image/jpeg'
          : bytes.subarray(0, 4).toString() === 'RIFF' &&
              bytes.subarray(8, 12).toString() === 'WEBP'
            ? 'image/webp'
            : draft.sourcePath.startsWith(`org/${organizationId}/source/`) &&
                draft.sourcePath.endsWith('.mail-evidence.txt')
              ? 'text/plain; charset=utf-8'
              : null;
  if (!mime)
    return fail(
      'This source format cannot be previewed safely. Use the original PDF, PNG, JPEG or WebP.',
      415,
      'unsupported_source',
    );
  return new Response(new Uint8Array(bytes), {
    headers: {
      'content-type': mime,
      'content-disposition': 'inline; filename="purchase-source"',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'referrer-policy': 'no-referrer',
    },
  });
}
