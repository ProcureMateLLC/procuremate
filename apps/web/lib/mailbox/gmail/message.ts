import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { UPLOAD_MAX_BYTES } from '@/lib/uploads/limits';
import {
  gmailIdSchema,
  attachmentIdSchema,
  historyIdSchema,
  GmailReadError,
  type GmailReader,
} from './read';

const headers = z
  .array(z.object({ name: z.string().max(100), value: z.string().max(8192) }))
  .max(200);
const metadataSchema = z.object({
  id: gmailIdSchema,
  historyId: historyIdSchema,
  internalDate: z.string().regex(/^\d{1,16}$/),
  labelIds: z.array(z.string().max(256)).max(1000),
  payload: z.object({ headers: headers.default([]) }),
});
export function gmailMetadata(raw: unknown) {
  const parsed = metadataSchema.safeParse(raw);
  if (!parsed.success) throw new GmailReadError('invalid_response');
  const m = parsed.data;
  const receivedAt = Number(m.internalDate);
  if (!Number.isSafeInteger(receivedAt) || receivedAt < 0 || receivedAt > 8640000000000000)
    throw new GmailReadError('invalid_response');
  const header = (name: string) =>
    m.payload.headers
      .filter((h) => h.name.toLowerCase() === name)
      .map((h) => h.value)
      .join('\n');
  return {
    id: m.id,
    revision: m.historyId,
    receivedAt,
    labels: m.labelIds,
    subject: header('subject'),
    sender: header('from'),
    messageId: header('message-id'),
  };
}
export type MailKind =
  'invoice' | 'receipt' | 'order_confirmation' | 'shipment' | 'cancellation' | 'credit' | 'unknown';
/** A classification hint, not authority or a verified financial fact. */
export function classifyMail(subject: string): MailKind {
  const found: MailKind[] = [];
  if (/\b(credit|refund)\b/i.test(subject)) found.push('credit');
  if (/\b(cancelled|canceled|cancellation)\b/i.test(subject)) found.push('cancellation');
  if (/\b(shipped|shipment|dispatch|delivery)\b/i.test(subject)) found.push('shipment');
  if (/\b(invoice|bill)\b/i.test(subject)) found.push('invoice');
  if (/\b(receipt)\b/i.test(subject)) found.push('receipt');
  if (
    /\border\b.*\b(confirm|confirmed|confirmation)\b/i.test(subject) ||
    /\bconfirmation\b.*\border\b/i.test(subject)
  )
    found.push('order_confirmation');
  return found.length === 1 ? found[0]! : 'unknown';
}
/** Ambiguous document kinds still need review; ambiguity must not hide a candidate. */
export function isProcurementSubject(subject: string): boolean {
  return /\b(invoice|bill|receipt|order|shipment|shipped|dispatch|delivery|credit|refund|cancelled|canceled|cancellation)\b/i.test(
    subject,
  );
}
export interface MailPart {
  id: string;
  mime: string;
  bytes: Buffer;
  hash: string;
  fileName: string;
}
export interface MailContent {
  metadata: ReturnType<typeof gmailMetadata>;
  kind: MailKind;
  parts: MailPart[];
  gaps: string[];
}
const bodySchema = z.object({
  size: z.number().int().nonnegative().max(UPLOAD_MAX_BYTES.invoice),
  data: z
    .string()
    .max(36 * 1024 * 1024)
    .optional(),
  attachmentId: attachmentIdSchema.optional(),
});
const partSchema = z.object({
  partId: z.string().max(256),
  mimeType: z.string().max(200),
  filename: z.string().max(1000).default(''),
  headers: headers.optional(),
  body: bodySchema,
  parts: z.array(z.unknown()).max(100).optional(),
});
export function decodeMailBody(raw: unknown): Buffer {
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success || parsed.data.data === undefined)
    throw new GmailReadError('invalid_response');
  const { data, size } = parsed.data;
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(data) || data.replace(/=+$/, '').length % 4 === 1)
    throw new GmailReadError('invalid_response');
  const bytes = Buffer.from(data, 'base64url');
  if (bytes.length !== size || bytes.toString('base64url') !== data.replace(/=+$/, ''))
    throw new GmailReadError('invalid_response');
  return bytes;
}
function sniff(bytes: Buffer, mime: string) {
  if (mime === 'application/pdf') return bytes.subarray(0, 5).toString() === '%PDF-';
  if (mime === 'image/png')
    return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mime === 'image/jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (mime === 'image/webp')
    return (
      bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP'
    );
  return false;
}
export async function readMailContent(reader: GmailReader, id: string): Promise<MailContent> {
  const raw = await reader.message(id);
  const metadata = gmailMetadata(raw);
  if (metadata.id !== id) throw new GmailReadError('invalid_response');
  const payload = z.object({ payload: z.unknown() }).parse(raw).payload;
  const queue = [{ raw: payload, depth: 0 }];
  const seen = new Set<string>(),
    parts: MailPart[] = [],
    gaps: string[] = [];
  let count = 0,
    total = 0;
  for (const entry of queue) {
    if (++count > 100 || entry.depth > 10) {
      gaps.push('mime_limit');
      break;
    }
    const parsed = partSchema.safeParse(entry.raw);
    if (!parsed.success) {
      gaps.push('invalid_part');
      continue;
    }
    const part = parsed.data;
    if (seen.has(part.partId)) {
      gaps.push('duplicate_part');
      continue;
    }
    seen.add(part.partId);
    if (part.mimeType.startsWith('multipart/')) {
      for (const child of part.parts ?? []) queue.push({ raw: child, depth: entry.depth + 1 });
      continue;
    }
    const text = part.mimeType.toLowerCase() === 'text/plain';
    const supported =
      text || ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'].includes(part.mimeType);
    if (!supported) {
      // HTML alternatives are never rendered or fetched. An attachment is different:
      // an unsupported attached document must remain visible as a coverage gap.
      if (part.mimeType !== 'text/html' || part.filename) gaps.push('unsupported_part');
      continue;
    }
    if (
      parts.length >= 10 ||
      part.body.size > UPLOAD_MAX_BYTES.invoice ||
      total + part.body.size > UPLOAD_MAX_BYTES.invoice ||
      (text && part.body.size > 100000)
    ) {
      gaps.push('attachment_limit');
      continue;
    }
    try {
      const rawBody = part.body.attachmentId
        ? await reader.attachment(id, part.body.attachmentId)
        : part.body;
      const bytes = decodeMailBody(rawBody);
      if (bytes.length !== part.body.size) throw new GmailReadError('invalid_response');
      if (text) {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } else if (!sniff(bytes, part.mimeType)) throw new GmailReadError('invalid_response');
      total += bytes.length;
      parts.push({
        id: part.partId,
        mime: part.mimeType,
        bytes,
        hash: createHash('sha256').update(bytes).digest('hex'),
        fileName: part.filename,
      });
    } catch (error) {
      if (
        error instanceof GmailReadError &&
        ['needs_reauth', 'forbidden', 'limit', 'unavailable'].includes(error.code)
      )
        throw error;
      gaps.push('missing_or_invalid_attachment');
    }
  }
  if (!parts.length) gaps.push('no_readable_evidence');
  return { metadata, kind: classifyMail(metadata.subject), parts, gaps: [...new Set(gaps)] };
}
