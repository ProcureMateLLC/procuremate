import type { NextRequest } from 'next/server';
import { handleInvoiceExtract } from '@/lib/invoices/extract-handler';

export const runtime = 'nodejs';
export const maxDuration = 300;

/** Versioned draft document response; no invoice, payment or stock posting. */
export function POST(req: NextRequest) {
  return handleInvoiceExtract(req, 'v2');
}
