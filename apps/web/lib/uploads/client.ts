import { createClient } from '@/lib/supabase/client';
import {
  exceedsUploadLimit,
  needsDirectUpload,
  tooLargeMessage,
  type UploadResource,
} from './limits';

/**
 * The browser half of the two-path upload seam.
 *
 * Under `REQUEST_BODY_MAX_BYTES` a file goes as an ordinary multipart POST — one
 * round trip, unchanged from before. Over it, the file would be destroyed at the
 * Vercel edge (see `limits.ts`), so it goes straight to Supabase Storage on a
 * signed URL and only the resulting key is POSTed to the processing route.
 *
 * Every caller gets this decision for free, which is the point: the previous code
 * made it independently at five call sites and got it wrong at all of them.
 */

/** The file is larger than this resource allows anywhere. Not retryable. */
class UploadTooLargeError extends Error {
  constructor(resource: UploadResource) {
    super(tooLargeMessage(resource));
    this.name = 'UploadTooLargeError';
  }
}

/** The request never reached the server. Retryable — genuinely a connection problem. */
class UploadNetworkError extends Error {
  constructor(message = 'Couldn’t reach the server — check your connection and try again.') {
    super(message);
    this.name = 'UploadNetworkError';
  }
}

/** The direct-to-Storage leg failed. Distinct from a plain connection drop. */
class UploadStorageError extends Error {
  constructor(message = 'Couldn’t upload that file. Please try again.') {
    super(message);
    this.name = 'UploadStorageError';
  }
}

export interface UploadOptions {
  file: File;
  resource: UploadResource;
  /** The route that processes the file (parse, extract, scan…). */
  endpoint: string;
  /** The route that mints a signed upload URL. Guests use the room-QR variant. */
  signEndpoint?: string;
  signal?: AbortSignal;
}

interface SignedTicket {
  bucket: string;
  key: string;
  token: string;
}

/**
 * Upload `file` and return the processing route's raw `Response`, so callers keep
 * using their existing `{ ok, data, error }` unwrapping.
 *
 * Throws `UploadTooLargeError` / `UploadNetworkError` / `UploadStorageError` —
 * distinguishable on purpose. Collapsing all three into one "check your
 * connection" string is what made the original bug so hard to see.
 */
export async function uploadForProcessing(opts: UploadOptions): Promise<Response> {
  const { file, resource, endpoint, signEndpoint = '/api/uploads/sign', signal } = opts;

  if (exceedsUploadLimit(file.size, resource)) {
    throw new UploadTooLargeError(resource);
  }

  if (!needsDirectUpload(file.size)) {
    const form = new FormData();
    form.append('file', file);
    return post(endpoint, { method: 'POST', body: form, signal });
  }

  const ticket = await signUpload(signEndpoint, file, resource, signal);
  await putToStorage(ticket, file);

  return post(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      upload_key: ticket.key,
      mime: file.type || undefined,
      file_name: file.name || undefined,
    }),
    signal,
  });
}

/** fetch() that reports a genuine transport failure as one, and nothing else as one. */
async function post(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new UploadNetworkError();
  }
}

async function signUpload(
  signEndpoint: string,
  file: File,
  resource: UploadResource,
  signal?: AbortSignal,
): Promise<SignedTicket> {
  const res = await post(signEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      resource,
      file_name: file.name || 'upload',
      mime: file.type || 'application/octet-stream',
      // Lets the server refuse an over-limit file before the bytes are sent.
      byte_size: file.size,
    }),
    signal,
  });

  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    data?: SignedTicket;
    error?: { message?: string };
  } | null;

  if (!res.ok || !body?.ok || !body.data) {
    throw new UploadStorageError(body?.error?.message ?? 'Could not start the upload.');
  }
  return body.data;
}

async function putToStorage(ticket: SignedTicket, file: File): Promise<void> {
  const supabase = createClient();
  const { error } = await supabase.storage
    .from(ticket.bucket)
    .uploadToSignedUrl(ticket.key, ticket.token, file, { contentType: file.type || undefined });
  if (error) {
    throw new UploadStorageError(error.message);
  }
}
