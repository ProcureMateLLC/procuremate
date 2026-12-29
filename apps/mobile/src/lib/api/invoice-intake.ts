import type {
  MobileInvoiceExtraction,
  MobileInvoiceFileResult,
  MobileInvoiceLine,
} from '@procuremate/shared-types';
import { z } from 'zod';

import { pickDocument, type SelectedDocument } from '../device/document';
import { pickPhoto } from '../device/photo-library';
import type { MobileProductQueryScope } from '../query/query-key';
import { createDefaultAuthorizedTransport, type AuthorizedTransport } from './authorized-transport';
import { apiRequest, parseApiErrorResponse, type ApiClient } from './client';
import { uploadInvoice } from './upload';

/**
 * Native invoice intake: photograph a receipt or choose a PDF and have it read.
 *
 * This only extracts. No `invoices` row is created here — the person confirms
 * the reading first, matching the web flow, and `invoice_approval` stays a
 * server-side capability regardless.
 */

// Extraction is a vision call over a whole document, not a single field read.
const EXTRACT_TIMEOUT_MS = 300_000;

// The extractor's own line shape (snake_case, loose types), normalized below
// into the one `MobileInvoiceLine` every other invoice surface speaks. A line
// that cannot be read is dropped rather than guessed at.
const extractedLineSchema = z
  .object({
    description: z.string().trim().min(1),
    quantity: z.number().finite(),
    unit_price: z.number().nullish(),
    amount: z.number().nullish(),
  })
  .passthrough();

const extractionEnvelopeSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    extracted: z.object({
      vendor_name: z.string().nullable(),
      invoice_date: z.string().nullable(),
      total_amount: z.number().nullable(),
      lines: z.array(z.unknown()),
      confidence: z.number(),
      reconciled: z.boolean(),
    }),
    file_path: z.string().min(1),
  }),
});

function toInvoiceLines(raw: readonly unknown[]): MobileInvoiceLine[] {
  return raw.flatMap((entry) => {
    const parsed = extractedLineSchema.safeParse(entry);
    if (!parsed.success) return [];
    return [
      {
        description: parsed.data.description,
        quantity: parsed.data.quantity,
        unitPrice: parsed.data.unit_price ?? null,
        amount: parsed.data.amount ?? null,
      },
    ];
  });
}

const invoiceFileResultSchema: z.ZodType<MobileInvoiceFileResult> = z
  .object({
    invoiceId: z.string().uuid(),
    approved: z.boolean(),
    linesStocked: z.number().int().nonnegative(),
    unmatched: z.array(z.string().trim().min(1)),
  })
  .strict();

/**
 * Records the invoice that was just read, stocking its lines when every one of
 * them matches a product.
 *
 * `requestKey` must be stable across retries of the SAME invoice: it is claimed
 * before the row is written, so a retry cannot file the same photograph twice.
 */
export function fileInvoice(
  input: Readonly<{ extraction: MobileInvoiceExtraction; requestKey: string }>,
  {
    client = defaultIntakeClient,
    signal,
  }: Readonly<{
    client?: Pick<ApiClient, 'request'>;
    signal?: AbortSignal;
  }> = {},
): Promise<MobileInvoiceFileResult> {
  return client.request('/api/mobile/invoices/file', invoiceFileResultSchema, {
    body: {
      vendor_name: input.extraction.vendorName,
      invoice_date: input.extraction.invoiceDate,
      total_amount: input.extraction.totalAmount,
      file_path: input.extraction.filePath,
      lines: input.extraction.lines,
    },
    idempotencyKey: input.requestKey,
    method: 'POST',
    signal,
  });
}

const defaultIntakeClient: Pick<ApiClient, 'request'> = {
  request: (path, schema, options) => apiRequest(path, schema, options),
};

/** A file the person chose, normalized across the document and photo pickers. */
export type InvoiceSource =
  Readonly<{ status: 'cancelled' }> | Readonly<{ status: 'selected'; file: SelectedDocument }>;

export async function pickInvoiceDocument(): Promise<InvoiceSource> {
  const result = await pickDocument();
  return result.status === 'cancelled'
    ? { status: 'cancelled' }
    : { status: 'selected', file: result.document };
}

/**
 * A photo of a receipt, normalized and compressed the same way a shelf capture
 * is, so a camera's full-resolution output never goes over a handheld link.
 */
export async function pickInvoicePhoto(): Promise<InvoiceSource> {
  const result = await pickPhoto();
  if (result.status === 'cancelled') return { status: 'cancelled' };
  return {
    status: 'selected',
    file: {
      uri: result.image.uri,
      name: 'receipt.jpg',
      mimeType: result.image.mimeType,
      size: undefined,
    },
  };
}

export async function extractInvoiceFile(
  file: SelectedDocument,
  {
    byteSize,
    replayId,
    scope,
    signal,
    transport,
    upload = uploadInvoice,
  }: Readonly<{
    byteSize?: number;
    replayId?: string;
    scope?: MobileProductQueryScope;
    signal?: AbortSignal;
    transport?: AuthorizedTransport;
    upload?: typeof uploadInvoice;
  }> = {},
): Promise<MobileInvoiceExtraction> {
  const direct = directUploadOptions(file, { byteSize, replayId, scope });
  const uploaded = direct === null ? null : await upload({ ...direct, signal });
  const body =
    uploaded === null
      ? inlineInvoiceBody(file)
      : JSON.stringify({
          upload_key: uploaded.key,
          file_name: file.name,
          mime: file.mimeType,
        });

  const lease = await (transport ?? getDefaultTransport()).request('/api/invoices/extract', {
    body,
    headers: uploaded === null ? undefined : { 'Content-Type': 'application/json' },
    method: 'POST',
    signal,
    timeoutMs: EXTRACT_TIMEOUT_MS,
  });

  try {
    if (!lease.response.ok) return await parseApiErrorResponse(lease.response);
    const envelope = extractionEnvelopeSchema.parse(await lease.race(lease.response.json()));
    const { extracted, file_path: filePath } = envelope.data;
    const lines = toInvoiceLines(extracted.lines);
    return {
      vendorName: extracted.vendor_name,
      invoiceDate: extracted.invoice_date,
      totalAmount: extracted.total_amount,
      lineCount: extracted.lines.length,
      lines,
      confidence: extracted.confidence,
      reconciled: extracted.reconciled,
      filePath,
    };
  } finally {
    lease.dispose();
  }
}

function inlineInvoiceBody(file: SelectedDocument): FormData {
  const body = new FormData();
  // React Native's FormData takes a file descriptor rather than a Blob, and the
  // Content-Type header is deliberately left unset so fetch writes the
  // multipart boundary itself.
  body.append('file', {
    name: file.name,
    type: file.mimeType,
    uri: file.uri,
  } as unknown as Blob);
  return body;
}

function directUploadOptions(
  file: SelectedDocument,
  options: Readonly<{
    byteSize?: number;
    replayId?: string;
    scope?: MobileProductQueryScope;
  }>,
) {
  if (
    options.byteSize === undefined ||
    options.replayId === undefined ||
    options.scope === undefined ||
    !isInvoiceUploadMime(file.mimeType)
  ) {
    return null;
  }
  return {
    byteSize: options.byteSize,
    fileName: file.name,
    idempotencyKey: options.replayId,
    mime: file.mimeType,
    privateFilePath: file.uri,
    scope: options.scope,
  };
}

export type InvoiceUploadMime =
  'application/pdf' | 'image/jpeg' | 'image/png' | 'image/heic' | 'image/heif';

export function isInvoiceUploadMime(value: string): value is InvoiceUploadMime {
  return ['application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/heif'].includes(value);
}

let defaultTransport: AuthorizedTransport | null = null;

function getDefaultTransport(): AuthorizedTransport {
  defaultTransport ??= createDefaultAuthorizedTransport(globalThis.fetch);
  return defaultTransport;
}
