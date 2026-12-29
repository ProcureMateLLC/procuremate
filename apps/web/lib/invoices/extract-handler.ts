import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { fail, fromError, ok, failInternal } from '@/lib/api/respond';
import { assertAiCredit } from '@/lib/ai-credit/gate';
import {
  extractInvoice,
  extractInvoiceFromText,
  extractInvoiceDocument,
  extractInvoiceDocumentFromText,
} from '@/lib/claude/invoice-extraction';
import { InvoiceReviewRequired } from './invoice-document';
import { logger } from '@/lib/logger';
import { isHeic, heicToJpeg } from '@/lib/images/heic';
import { dataFileFormat, dataFileToText } from '@/lib/invoices/data-file';
import { signInvoiceFile, storeInvoiceFile } from '@/lib/invoices/store-file';
import { resolveUpload } from '@/lib/uploads/server';
import { normalizeVendorName } from '@/lib/invoices/vendor';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';

/**
 * Extract-only invoice OCR endpoint. Stores the file in Storage and runs
 * Claude vision, but does NOT insert an `invoices` row. Returns the parsed
 * result to the client so it can be reviewed before anything is written.
 *
 * Callers: the web add-item sheet (which confirms the lines through
 * POST /api/chat/confirm) and the handheld's invoice intake (which records the
 * invoice through /api/mobile/invoices). Both versions share the same resource,
 * authorization, metering and storage protections. Neither posts financial facts.
 */

// Image + PDF go through Claude vision; everything else (CSV/Excel/text) is
// converted to text and parsed via the text-extraction path.
const VISION_MIME = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export async function handleInvoiceExtract(req: NextRequest, version: 'legacy' | 'v2') {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const limited = await checkRateLimit(rateLimiters.ai, session.userId);
    if (limited) return limited;

    const noCredit = await assertAiCredit(session.organizationId);

    if (noCredit) return noCredit;

    if (!process.env.ANTHROPIC_API_KEY) {
      return fail('Invoice OCR is not configured. Set ANTHROPIC_API_KEY.', 503);
    }

    // Multi-page scanned invoices routinely exceed the function body limit, so
    // this accepts either an inline file or a key the browser uploaded straight
    // to the invoices bucket. See lib/uploads/limits.ts.
    const resolved = await resolveUpload(req, {
      resource: 'invoice',
      orgId: session.organizationId,
    });
    if (!resolved.ok) return resolved.response;

    let buffer = resolved.upload.bytes;
    let mimeType = resolved.upload.mime;
    const fileName = resolved.upload.fileName;

    // iPhone photos arrive as HEIC, which neither browsers nor Claude vision can
    // read. Convert to JPEG up front (before the allow-list check) so the rest
    // of the pipeline is format-blind and the stored file is viewable.
    let converted = false;
    if (isHeic(mimeType, fileName)) {
      try {
        buffer = await heicToJpeg(buffer);
        mimeType = 'image/jpeg';
        converted = true;
      } catch {
        return fail('Could not read that HEIC photo — try a JPEG, PNG, or PDF.', 422);
      }
    }

    const isVision = VISION_MIME.has(mimeType);
    const dataFmt = isVision ? null : dataFileFormat(mimeType, fileName);
    if (!isVision && !dataFmt) {
      return fail(`Unsupported file type: ${mimeType || fileName}`, 415);
    }

    const admin = createServiceRoleClient();
    let path: string;
    let fileUrl: string | null;
    try {
      // A direct upload is already in the bucket — re-uploading would duplicate
      // it. The exception is HEIC: we store the CONVERTED jpeg so the preview
      // link is viewable, which means writing a new object.
      if (resolved.upload.storageKey && !converted) {
        path = resolved.upload.storageKey;
        fileUrl = await signInvoiceFile(admin, path);
      } else {
        const stored = await storeInvoiceFile(admin, {
          orgId: session.organizationId,
          buffer,
          mime: mimeType,
          fileName,
        });
        path = stored.path;
        fileUrl = stored.signedUrl;
      }
    } catch (upErr) {
      return failInternal(upErr);
    }

    let parsed;
    try {
      // Metering happens inside the extractor, once per real Claude call — an
      // invoice whose arithmetic doesn't reconcile is re-read, and that second
      // call used to go unmetered entirely.
      const meter = { orgId: session.organizationId, sb: admin };
      if (version === 'v2') {
        parsed = isVision
          ? await extractInvoiceDocument(buffer, mimeType, meter)
          : await extractInvoiceDocumentFromText(
              await dataFileToText(buffer, mimeType, fileName),
              meter,
            );
        return ok({
          extracted: {
            ...parsed,
            vendor_name: normalizeVendorName(parsed.vendor_name, session.organizationName),
          },
          file_url: fileUrl,
          file_path: path,
        });
      }
      parsed = isVision
        ? await extractInvoice(buffer, mimeType, meter)
        : await extractInvoiceFromText(await dataFileToText(buffer, mimeType, fileName), meter);
      // The numbers didn't add up even after a re-read — surface it (the client
      // gets `reconciled`/`confidence` below to flag for a human) rather than
      // letting a mis-OCR'd invoice look clean.
      if (!parsed.reconciled) {
        logger.warn('invoice extraction did not reconcile', {
          organization_id: session.organizationId,
          confidence: parsed.confidence,
        });
      }
    } catch (err) {
      if (err instanceof InvoiceReviewRequired)
        return fail(err.message, 422, 'invoice_review_required');
      // Do NOT insert a failed row — nothing persists on extract failure. Surface
      // a generic 502; the raw Claude/SDK error (which can embed request detail)
      // goes to the logger + Sentry, not the client.
      return failInternal(err, 502);
    }

    return ok(
      {
        extracted: {
          // Extraction already drops sentinels + our own brand; the org context
          // here also catches the org listing itself as its own supplier.
          vendor_name: normalizeVendorName(parsed.vendor_name, session.organizationName),
          invoice_date: parsed.invoice_date,
          total_amount: parsed.total_amount,
          lines: parsed.lines,
          // Reconciliation trust (see reconcileInvoice): lets the client flag an
          // invoice whose line items / total didn't add up for a human check.
          confidence: parsed.confidence,
          reconciled: parsed.reconciled,
        },
        file_url: fileUrl,
        file_path: path,
      },
      { status: 200 },
    );
  } catch (err) {
    return fromError(err);
  }
}
