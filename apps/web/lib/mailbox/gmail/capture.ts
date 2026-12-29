import 'server-only';
import { recordRestockMetric } from '@/lib/observability/restock';
import type { InvoiceDocumentV2 } from '@procuremate/shared-types';
import type { AiMeter } from '@/lib/ai-credit/record';
import {
  extractInvoiceDocument,
  extractInvoiceDocumentFromText,
  type InvoiceExecution,
} from '@/lib/claude/invoice-extraction';
import { reviewDocument } from '@/lib/invoices/purchase-review';
import {
  gmailMetadata,
  readMailContent,
  isProcurementSubject,
  type MailPart,
  type MailKind,
  type MailContent,
} from './message';
import type { GmailSyncScope } from './sync';
import { GmailReadError, assertGmailReaderScope, type GmailReader } from './read';
import { gmailConsentSchema } from './contracts';

export class GmailCaptureProblem extends Error {
  constructor(
    readonly reason:
      | 'extraction_result_unknown'
      | 'extraction_budget_unavailable'
      | 'extraction_time_limit'
      | 'extraction_model_unavailable',
  ) {
    super(reason);
  }
}

export interface GmailCaptureSink {
  /** P14 connection/purpose/budget authorization, durable cost reservation and retry identity.
   * Production must reuse existing billing/metering; this ticket supplies no replacement. */
  authorizeExtraction(
    scope: GmailSyncScope,
    messageId: string,
    part: MailPart,
  ): Promise<AiMeter & { execution?: InvoiceExecution; reviewId?: string }>;
  /** Retain selected evidence via existing invoice storage/review. Hashes are delivery
   * evidence, not purchase keys. Resolve P05 matches on explicit review; NEVER post here. */
  review(input: {
    scope: GmailSyncScope;
    messageId: string;
    revision: string;
    receivedAt: number;
    kind: MailKind;
    part: MailPart;
    document: InvoiceDocumentV2;
    coverageGaps: string[];
  }): Promise<{ reviewId: string }>;
  gap(input: { scope: GmailSyncScope; messageId: string; reason: string }): Promise<void>;
}
/** Job consumer after P14 authenticates source and checks live connection. No invoice implies paid/received. */
async function captureSelectedMessage(
  scope: GmailSyncScope,
  id: string,
  reader: GmailReader,
  sink: GmailCaptureSink,
  candidateSource: 'history' | 'procurement_search' = 'history',
) {
  assertGmailReaderScope(scope.binding, reader);
  gmailConsentSchema.parse(scope.consent);
  if (!Number.isSafeInteger(scope.authorizedAt) || scope.authorizedAt < 0)
    throw new GmailReadError('invalid_response');
  let metadata: ReturnType<typeof gmailMetadata>;
  try {
    metadata = gmailMetadata(await reader.metadata(id));
  } catch (error) {
    if (error instanceof GmailReadError && error.code === 'missing') {
      await sink.gap({ scope, messageId: id, reason: 'message_deleted_or_unavailable' });
      return { reviews: [], state: 'gap' as const };
    }
    throw error;
  }
  if (metadata.id !== id) throw new GmailReadError('invalid_response');
  const earliest = scope.authorizedAt - scope.consent.historyDays * 86400000;
  if (
    metadata.receivedAt < earliest ||
    metadata.labels.some((l) => ['SENT', 'DRAFT', 'SPAM', 'TRASH'].includes(l)) ||
    (scope.consent.folders === 'inbox' && !metadata.labels.includes('INBOX'))
  )
    return { reviews: [], state: 'outside_selection' as const };
  // History is mailbox-wide metadata. Fetch bodies only for procurement candidates.
  // Unknown-subject PDF candidates from backfill still need explicit review, no broad mailbox crawl.
  if (!isProcurementSubject(metadata.subject) && candidateSource !== 'procurement_search') {
    return { reviews: [], state: 'not_candidate' as const };
  }
  let content: MailContent;
  try {
    content = await readMailContent(reader, id);
  } catch (error) {
    if (!(error instanceof GmailReadError) || error.code !== 'missing') throw error;
    await sink.gap({ scope, messageId: id, reason: 'message_deleted_or_unavailable' });
    return { reviews: [], state: 'gap' as const };
  }
  // A label change between metadata and full read must not expand consent.
  if (
    content.metadata.labels.some((l) => ['SENT', 'DRAFT', 'SPAM', 'TRASH'].includes(l)) ||
    (scope.consent.folders === 'inbox' && !content.metadata.labels.includes('INBOX'))
  )
    return { reviews: [], state: 'outside_selection' as const };
  const reviews: string[] = [];
  let extractionFailed = false;
  for (const part of content.parts) {
    const meter = await sink.authorizeExtraction(scope, id, part);
    if (meter.orgId !== scope.binding.organizationId) throw new GmailReadError('forbidden');
    if (meter.reviewId) {
      reviews.push(meter.reviewId);
      continue;
    }
    let document: InvoiceDocumentV2;
    const extractionStarted = performance.now();
    try {
      document = reviewDocument(
        part.mime === 'text/plain'
          ? await extractInvoiceDocumentFromText(
              part.bytes.toString('utf8'),
              meter,
              meter.execution,
            )
          : await extractInvoiceDocument(part.bytes, part.mime, meter, meter.execution),
      );
    } catch (error) {
      recordRestockMetric({
        stage: 'gmail_extract',
        outcome: 'unavailable',
        durationMs: performance.now() - extractionStarted,
      });
      extractionFailed = true;
      await sink.gap({
        scope,
        messageId: id,
        reason: error instanceof GmailCaptureProblem ? error.reason : 'extraction_failed',
      });
      continue;
    }
    recordRestockMetric({
      stage: 'gmail_extract',
      outcome: 'success',
      durationMs: performance.now() - extractionStarted,
      rows: document.lines.length,
    });
    // Original document date is kept, including null. Mail receipt/ingestion never fills it in.
    const result = await sink.review({
      scope,
      messageId: id,
      revision: content.metadata.revision,
      receivedAt: content.metadata.receivedAt,
      kind: content.kind,
      part,
      document,
      coverageGaps: content.gaps,
    });
    reviews.push(result.reviewId);
  }
  for (const reason of content.gaps) await sink.gap({ scope, messageId: id, reason });
  return {
    reviews,
    state:
      content.gaps.length || extractionFailed ? ('gap' as const) : ('review_required' as const),
  };
}

/** Observations describe this local processing step, never mailbox completeness. */
export async function captureGmailMessage(...args: Parameters<typeof captureSelectedMessage>) {
  const started = performance.now();
  try {
    const result = await captureSelectedMessage(...args);
    recordRestockMetric({
      stage: 'gmail_capture',
      outcome: result.state === 'gap' ? 'gap' : 'success',
      durationMs: performance.now() - started,
      rows: result.reviews.length,
      sourceAgeMs: null,
    });
    return result;
  } catch (error) {
    recordRestockMetric({
      stage: 'gmail_capture',
      outcome:
        error instanceof GmailReadError
          ? error.code === 'invalid_response'
            ? 'invalid'
            : error.code
          : 'unavailable',
      durationMs: performance.now() - started,
    });
    throw error;
  }
}
