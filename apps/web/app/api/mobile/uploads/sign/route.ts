import {
  parseMobileInvoiceUploadReplayId,
  parseMobileShelfUploadReplayId,
} from '@procuremate/shared-types';
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { fail, fromError, ok } from '@/lib/api/respond';
import { exceedsBodyLimit } from '@/lib/api/body-limit';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { exceedsUploadLimit, tooLargeMessage, type UploadResource } from '@/lib/uploads/limits';
import { UPLOAD_RESOURCES } from '@/lib/uploads/resources';
import { createDirectUpload, type DirectUploadTicket } from '@/lib/uploads/server';

export const dynamic = 'force-dynamic';

const commonFields = {
  byte_size: z.number().int().positive(),
  file_name: z.string().trim().min(1).max(255),
} as const;

const bodySchema = z.discriminatedUnion('resource', [
  z
    .object({
      ...commonFields,
      resource: z.literal('shelf-photo'),
      mime: z.literal('image/jpeg'),
    })
    .strict(),
  z
    .object({
      ...commonFields,
      resource: z.literal('invoice'),
      mime: z.enum(['application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/heif']),
    })
    .strict(),
]);
const SIGN_BODY_MAX_BYTES = 8 * 1024;

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const contentType = request.headers.get('content-type');
    if (contentType?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      return fail('Content-Type must be application/json', 415, 'unsupported_media_type');
    }
    if (
      exceedsBodyLimit(
        {
          method: request.method,
          pathname: new URL(request.url).pathname,
          contentType,
          contentLength: request.headers.get('content-length'),
        },
        SIGN_BODY_MAX_BYTES,
      )
    ) {
      return fail('Request body exceeds the upload limit', 413, 'payload_too_large');
    }
    // Streams with a hard byte cap; overflow throws PayloadTooLargeError → 413 via fromError.
    const body = bodySchema.parse(await readBoundedJson(request, SIGN_BODY_MAX_BYTES));
    if (exceedsUploadLimit(body.byte_size, body.resource)) {
      return fail(tooLargeMessage(body.resource), 413, 'upload_too_large');
    }
    const replayId = request.headers.get('x-client-request-id') ?? '';
    const replay =
      body.resource === 'shelf-photo'
        ? parseMobileShelfUploadReplayId(replayId)
        : parseMobileInvoiceUploadReplayId(replayId);
    if (replay?.byteSize !== body.byte_size) {
      return fail('Upload replay identity does not match the file', 422, 'invalid_replay_id');
    }
    const ticket = await createDirectUpload({
      resource: body.resource,
      orgId: session.organizationId,
      userId: session.userId,
      fileName: body.file_name,
      mime: body.mime,
      replayId,
    });
    if (
      !isTicketInSessionScope(
        ticket,
        body.resource,
        session.organizationId,
        session.userId,
        body.file_name,
        body.mime,
        replayId,
      )
    ) {
      throw new Error('Upload signer returned a ticket outside the authenticated scope');
    }

    return ok(ticket);
  } catch (error) {
    return fromError(error);
  }
}

function isTicketInSessionScope(
  ticket: DirectUploadTicket,
  resource: UploadResource,
  organizationId: string,
  userId: string,
  fileName: string,
  mime: string,
  replayId: string,
): boolean {
  const spec = UPLOAD_RESOURCES[resource];
  const expectedKey = spec.buildReplayKey?.({
    orgId: organizationId,
    userId,
    fileName,
    mime,
    replayId,
  });
  if (
    ticket.bucket !== spec.bucket ||
    ticket.token.trim() === '' ||
    /%(?:2e|2f|5c)/i.test(ticket.key) ||
    !spec.ownsKey(ticket.key, organizationId) ||
    ticket.key !== expectedKey
  ) {
    return false;
  }

  if (resource === 'invoice') {
    const parts = ticket.key.split('/');
    return (
      parts.length === 5 &&
      parts[0] === 'org' &&
      parts[1] === organizationId &&
      parts[2] === 'mobile' &&
      parts[3] === userId
    );
  }
  const parts = ticket.key.split('/');
  return (
    parts.length === 4 && parts[0] === organizationId && parts[1] === userId && parts[2] === 'scans'
  );
}
