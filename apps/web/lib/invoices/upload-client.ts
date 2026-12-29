import { uploadForProcessing } from '@/lib/uploads/client';
import { z } from 'zod';
import { invoiceDocumentSchema } from './invoice-document';

const extractedInvoiceSchema = z.strictObject({
  extracted: invoiceDocumentSchema,
  file_url: z.string().nullable(),
  file_path: z.string(),
});
export type ExtractedInvoice = z.infer<typeof extractedInvoiceSchema>;

/**
 * POST a file to the versioned document endpoint and return the structured draft.
 * Throws with `Error(body.error.message)` on !ok. The add-item sheet then
 * confirms the parsed lines through POST /api/chat/confirm.
 */
export async function extractInvoiceFile(file: File): Promise<ExtractedInvoice> {
  // A scanned multi-page invoice is routinely larger than a function body can
  // carry, so this uploads straight to Storage above the threshold rather than
  // being killed at the edge (lib/uploads/limits.ts).
  const res = await uploadForProcessing({
    file,
    resource: 'invoice',
    endpoint: '/api/invoices/extract-v2',
  });
  const body = (await res.json().catch(() => null)) as {
    ok: boolean;
    data?: unknown;
    error?: { message?: string };
  } | null;
  if (!res.ok || !body?.ok) {
    throw new Error(body?.error?.message ?? 'Extraction failed. Please try again.');
  }
  if (!body.data) {
    throw new Error('No data returned from extraction.');
  }
  const parsed = extractedInvoiceSchema.safeParse(body.data);
  if (!parsed.success) throw new Error('The invoice could not be read safely. Try another file.');
  return parsed.data;
}
