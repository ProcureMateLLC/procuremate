import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@procuremate/shared-types';
import { costMicros } from '@/lib/ai-credit/pricing';
import {
  acquireSourceLease,
  releaseSourceLease,
  SourceProcessingError,
} from '@/lib/sources/processing';
import { storeSourceInvoiceFile } from '@/lib/invoices/store-file';
import { invoiceSourceSchema } from '@/lib/invoices/invoice-document';
import { captureGmailMessage, GmailCaptureProblem, type GmailCaptureSink } from './capture';
import { gmailConsentSchema, type GmailConfig } from './contracts';
import { gmailSourceLifecycle } from './source-store';
import { getGmailAccess } from './lifecycle';
import { createGmailReader } from './read';
import type { GmailHttp } from './oauth';
import type { GmailSyncScope } from './sync';

type Client = SupabaseClient<Database>;
const claimSchema = z.strictObject({
  version: z.literal(1),
  intakeId: z.uuid(),
  objectId: z.string(),
  revision: z.string(),
  effectiveAt: z.string().nullable(),
  attempt: z.number().int().min(1).max(5),
  payload: z.strictObject({
    version: z.literal('gmail-message-hint-v1'),
    messageId: z.string(),
    change: z.enum(['inspect', 'deleted']),
    candidateSource: z.enum(['history', 'procurement_search']),
  }),
});
const partSchema = z.strictObject({
  partId: z.uuid(),
  sourcePath: z.string(),
  reviewId: z.uuid().nullable(),
});
const callSchema = z.strictObject({ token: z.uuid(), response: z.json().nullable() });
// Only structured business extraction is retained. Free text/thinking blocks
// could contain the transient email body and are never persisted here.
const responseSchema = z.object({
  model: z.literal('claude-sonnet-4-6'),
  stop_reason: z.string().nullable(),
  content: z
    .array(
      z.object({
        type: z.literal('tool_use'),
        id: z.string().max(200),
        name: z.literal('submit_invoice'),
        input: invoiceSourceSchema,
      }),
    )
    .max(1),
  usage: z.object({
    input_tokens: z.number().int().min(0).max(1_000_000),
    output_tokens: z.number().int().min(0).max(4096),
    cache_read_input_tokens: z.literal(0).nullish(),
    cache_creation_input_tokens: z.literal(0).nullish(),
  }),
});
function check(error: { code?: string } | null) {
  if (error)
    throw new SourceProcessingError(
      error.code === '42501' ? 'forbidden' : error.code === '23505' ? 'conflict' : 'unavailable',
    );
}

/** One message per invocation. Only Google/Anthropic transports may be doubled
 * in tests; authorization, leases, budgets, Storage and review writes are real. */
export async function captureGmailSource(
  client: Client,
  connectionId: string,
  config: GmailConfig,
  http: GmailHttp = {},
) {
  const lease = await acquireSourceLease(client, connectionId, 'gmail');
  if (!lease) return { state: 'busy' as const, reviews: [] };
  let intakeId: string | undefined;
  let failed = false;
  try {
    if (lease.status !== 'active') throw new SourceProcessingError('forbidden');
    const claimed = await client.rpc('source_claim_v1', {
      p_connection: connectionId,
      p_token: lease.token,
    });
    check(claimed.error);
    if (claimed.data === null) return { state: 'idle' as const, reviews: [] };
    const claim = claimSchema.parse(claimed.data);
    intakeId = claim.intakeId;
    if (claim.objectId !== claim.payload.messageId) throw new SourceProcessingError('conflict');
    const checkpoint = z
      .object({ authorizedAt: z.number().int().nonnegative() })
      .parse(lease.checkpoint);
    const scope: GmailSyncScope = {
      binding: { connectionId, organizationId: lease.organizationId, mailbox: lease.accountKey },
      consent: gmailConsentSchema.parse(lease.consent),
      authorizedAt: checkpoint.authorizedAt,
    };
    const args = { p_connection: connectionId, p_token: lease.token, p_intake: intakeId };
    const gaps = new Set<string>();
    const parts = new Map<string, z.infer<typeof partSchema>>();
    const started = Date.now();
    const sink: GmailCaptureSink = {
      async authorizeExtraction(binding, messageId, part) {
        if (binding !== scope || messageId !== claim.objectId)
          throw new SourceProcessingError('forbidden');
        const result = await client.rpc('gmail_document_part_v1', {
          ...args,
          p_hash: part.hash,
          p_mime: part.mime,
        });
        check(result.error);
        const stored = partSchema.parse(result.data);
        parts.set(part.hash, stored);
        return {
          orgId: lease.organizationId,
          sb: client,
          ...(stored.reviewId ? { reviewId: stored.reviewId } : {}),
          execution: {
            async run(input, request) {
              // Full-context ceiling, never a token-estimation guarantee. Other
              // configured model generations need a reviewed price/bound first.
              if (input.model !== 'claude-sonnet-4-6' || input.maxOutputTokens !== 4096)
                throw new GmailCaptureProblem('extraction_model_unavailable');
              if (Date.now() - started > 45000)
                throw new GmailCaptureProblem('extraction_time_limit');
              const reservation = await client.rpc('source_extraction_reserve_v1', {
                ...args,
                p_part: stored.partId,
                p_attempt: input.attempt,
                p_model: input.model,
                p_max_output: input.maxOutputTokens,
              });
              if (reservation.error?.code === '23505')
                throw new GmailCaptureProblem('extraction_result_unknown');
              if (reservation.error?.message === 'forbidden: Insufficient unreserved source credit')
                throw new GmailCaptureProblem('extraction_budget_unavailable');
              check(reservation.error);
              const call = callSchema.parse(reservation.data);
              if (call.response !== null) return responseSchema.parse(call.response);
              try {
                const raw = await request();
                const blocks = raw.content.filter((block) => block.type === 'tool_use');
                const business =
                  blocks.length === 1 ? responseSchema.shape.content.safeParse(blocks) : null;
                // Even a malformed extraction consumed tokens. Settle its known
                // usage without retaining arbitrary provider text, then let the
                // existing extractor reject the empty tool result for review.
                const response = responseSchema.parse({
                  ...raw,
                  content: business?.success ? business.data : [],
                });
                const cost = costMicros(response.model, response.usage);
                if (cost === null) throw new SourceProcessingError('unavailable');
                const settled = await client.rpc('source_extraction_settle_v1', {
                  p_token: call.token,
                  p_response: response as Json,
                  p_cost: cost,
                });
                check(settled.error);
                return response;
              } catch {
                // A lost paid response or settlement receipt is not a zero-cost
                // failure. The next bounded run checks the durable record first.
                throw new GmailCaptureProblem('extraction_result_unknown');
              }
            },
          },
        };
      },
      async review(input) {
        const part = parts.get(input.part.hash);
        if (!part || input.scope !== scope || input.messageId !== claim.objectId)
          throw new SourceProcessingError('forbidden');
        // Body bytes are transient. Retain only the normalized business evidence
        // with an explicit warning that it is NOT the original email document.
        const bytes =
          input.part.mime === 'text/plain'
            ? Buffer.from(
                'Extracted business evidence from Gmail. This is not the original email. Compare with the original message before confirming.\n' +
                  JSON.stringify({ messageId: input.messageId, document: input.document }, null, 2),
              )
            : input.part.bytes;
        await storeSourceInvoiceFile(client, {
          path: part.sourcePath,
          orgId: lease.organizationId,
          bytes,
          mime: input.part.mime,
        });
        const staged = await client.rpc('gmail_stage_review_v1', {
          ...args,
          p_part: part.partId,
          p_input: {
            document: input.document as unknown as Json,
            retainedHash: createHash('sha256').update(bytes).digest('hex'),
            sourceRevision: input.revision,
            receivedAt: new Date(input.receivedAt).toISOString(),
            kind: input.kind,
          },
        });
        check(staged.error);
        return { reviewId: z.uuid().parse(staged.data) };
      },
      gap(input) {
        if (
          input.scope !== scope ||
          input.messageId !== claim.objectId ||
          !/^[a-z_]{1,100}$/.test(input.reason)
        )
          throw new SourceProcessingError('forbidden');
        gaps.add(input.reason);
        return Promise.resolve();
      },
    };
    const lifecycle = gmailSourceLifecycle(client, undefined, lease);
    const reader = createGmailReader(
      scope.binding,
      (binding) => getGmailAccess(binding, config, lifecycle, http),
      {
        fetch: http.fetch,
        now: http.now,
        maxRequests: 12,
        maxBytes: 32 * 1024 * 1024,
        maxDurationMs: 45000,
      },
    );
    const result =
      claim.payload.change === 'deleted'
        ? { reviews: [], state: 'deleted' as const }
        : await captureGmailMessage(
            scope,
            claim.objectId,
            reader,
            sink,
            claim.payload.candidateSource,
          );
    const finish = await client.rpc('gmail_finish_capture_v1', {
      ...args,
      p_reviews: result.reviews,
      p_gaps: [...gaps],
      p_state: result.state,
    });
    check(finish.error);
    return result;
  } catch (error) {
    failed = true;
    if (intakeId) {
      const result = await client.rpc('source_fail_v1', {
        p_connection: connectionId,
        p_token: lease.token,
        p_intake: intakeId,
        p_code: error instanceof z.ZodError ? 'invalid_source' : 'provider_unavailable',
      });
      if (result.error?.code !== '42501') check(result.error);
    }
    throw error;
  } finally {
    try {
      await releaseSourceLease(client, lease, failed ? 'provider_unavailable' : undefined);
    } catch (error) {
      if (!(error instanceof SourceProcessingError && error.code === 'forbidden')) throw error;
    }
  }
}
