import type {
  MobileInvoiceApproveLine,
  MobileInvoiceApproveResult,
  MobileInvoiceDetail,
  MobileInvoiceDetailLine,
  MobileInvoiceRejectResult,
  MobileInvoicesPage,
  MobileInvoiceSummary,
} from '@procuremate/shared-types';
import { z } from 'zod';

import { encodeRouteUuid } from '../navigation/route-id';
import { apiRequest, type ApiClient } from './client';
import type { MobileReadOptions } from './read-options';

const moneySchema = z.number().finite().nonnegative().nullable();
const invoiceDateSchema = z.iso.date().nullable();

const mobileInvoiceSummarySchema: z.ZodType<MobileInvoiceSummary> = z
  .object({
    id: z.string().uuid(),
    vendorName: z.string().trim().min(1),
    invoiceDate: invoiceDateSchema,
    totalAmount: moneySchema,
    kind: z.enum(['invoice', 'receipt']),
    ocrStatus: z.enum(['pending', 'in_progress', 'complete', 'failed']),
    reviewStatus: z.enum(['pending', 'approved', 'rejected']),
    paid: z.boolean(),
    lineCount: z.number().int().nonnegative(),
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

/**
 * A detail line also carries the strict matcher's verdict, so the phone can
 * offer "map to a product" only for lines it actually needs. `matched` and
 * `canonicalItemId` default when absent so a detail read from a server that
 * predates the match state still parses cleanly.
 */
const mobileInvoiceDetailLineSchema: z.ZodType<MobileInvoiceDetailLine> = z
  .object({
    description: z.string().trim().min(1),
    quantity: z.number().finite().positive(),
    unitPrice: moneySchema,
    amount: moneySchema,
    matched: z.boolean().default(false),
    canonicalItemId: z.string().uuid().nullable().default(null),
  })
  .strict();

const mobileInvoicesPageSchema: z.ZodType<MobileInvoicesPage> = z
  .object({
    items: z.array(mobileInvoiceSummarySchema),
    truncated: z.boolean(),
  })
  .strict();

const mobileInvoiceDetailSchema: z.ZodType<MobileInvoiceDetail> = z
  .object({
    invoice: mobileInvoiceSummarySchema,
    lines: z.array(mobileInvoiceDetailLineSchema),
    omittedLineCount: z.number().int().nonnegative(),
    extractedAt: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();

const mobileInvoiceApproveResultSchema: z.ZodType<MobileInvoiceApproveResult> = z
  .object({
    approved: z.boolean(),
    linesStocked: z.number().int().nonnegative(),
    unmatched: z.array(z.string()),
  })
  .strict();

const mobileInvoiceRejectResultSchema: z.ZodType<MobileInvoiceRejectResult> = z
  .object({
    id: z.string().uuid(),
    reviewStatus: z.literal('rejected'),
  })
  .strict();

export function loadInvoices({
  client = defaultInvoiceClient,
  signal,
}: MobileReadOptions = {}): Promise<MobileInvoicesPage> {
  return client.get('/api/mobile/invoices', mobileInvoicesPageSchema, { signal });
}

export function loadInvoiceDetail(
  invoiceId: string,
  { client = defaultInvoiceClient, signal }: MobileReadOptions = {},
): Promise<MobileInvoiceDetail> {
  return client.get(
    `/api/mobile/invoices/${encodeRouteUuid(invoiceId)}`,
    mobileInvoiceDetailSchema,
    {
      signal,
    },
  );
}

type InvoiceWriteOptions = Readonly<{
  client?: Pick<ApiClient, 'request'>;
  signal?: AbortSignal;
}>;

/**
 * Files the person's line mapping against a recorded invoice. Approval is
 * all-or-nothing on the server, so a partial retry would double-stock —
 * `requestKey` must stay stable across retries of the SAME approval; the
 * server claims it before the first write.
 */
export function approveInvoice(
  input: Readonly<{
    invoiceId: string;
    lines: readonly MobileInvoiceApproveLine[];
    requestKey: string;
  }>,
  { client = defaultInvoiceWriteClient, signal }: InvoiceWriteOptions = {},
): Promise<MobileInvoiceApproveResult> {
  return client.request(
    `/api/mobile/invoices/${encodeRouteUuid(input.invoiceId)}/approve`,
    mobileInvoiceApproveResultSchema,
    {
      body: { lines: input.lines },
      idempotencyKey: input.requestKey,
      method: 'POST',
      signal,
    },
  );
}

/**
 * Rejects a recorded invoice. The server's RPC is a conditional transition,
 * so a retry of a completed reject comes back as a 409 rather than a second
 * reject; no request key is needed.
 */
export function rejectInvoice(
  input: Readonly<{ invoiceId: string }>,
  { client = defaultInvoiceWriteClient, signal }: InvoiceWriteOptions = {},
): Promise<MobileInvoiceRejectResult> {
  return client.request(
    `/api/mobile/invoices/${encodeRouteUuid(input.invoiceId)}/reject`,
    mobileInvoiceRejectResultSchema,
    { body: {}, method: 'POST', signal },
  );
}

const defaultInvoiceClient: Pick<ApiClient, 'get'> = {
  get: (path, schema, options) => apiRequest(path, schema, options),
};

const defaultInvoiceWriteClient: Pick<ApiClient, 'request'> = {
  request: (path, schema, options) => apiRequest(path, schema, options),
};
