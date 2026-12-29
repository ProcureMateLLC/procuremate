import type { NextRequest } from 'next/server';
import { handleInvoiceExtract } from '@/lib/invoices/extract-handler';

export const runtime = 'nodejs';
export const maxDuration = 300;

/** Installed clients retain the original success/error shapes. */
export function POST(req: NextRequest) {
  return handleInvoiceExtract(req, 'legacy');
}
