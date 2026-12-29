import 'server-only';
import { z } from 'zod';
import { GmailError, type GmailBinding } from './contracts';
import { recordRestockMetric } from '@/lib/observability/restock';

export class GmailReadError extends Error {
  constructor(
    readonly code:
      'missing' | 'needs_reauth' | 'forbidden' | 'unavailable' | 'invalid_response' | 'limit',
  ) {
    super(code);
  }
}
export const gmailIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
export const attachmentIdSchema = z
  .string()
  .min(1)
  .max(8192)
  .refine((value) => value !== '.' && value !== '..');
export const historyIdSchema = z.string().regex(/^\d{1,40}$/);
const pageToken = z.string().min(1).max(4096).optional();
const ref = z.object({ id: gmailIdSchema });
const messagePage = z.object({
  messages: z.array(ref).max(500).default([]),
  nextPageToken: pageToken,
});
const event = z.object({ message: ref });
const historyPage = z.object({
  historyId: historyIdSchema,
  nextPageToken: pageToken,
  history: z
    .array(
      z.object({
        id: historyIdSchema,
        messagesAdded: z.array(event).max(5000).default([]),
        messagesDeleted: z.array(event).max(5000).default([]),
        labelsAdded: z.array(event).max(5000).default([]),
        labelsRemoved: z.array(event).max(5000).default([]),
      }),
    )
    .max(500)
    .default([]),
});

/** Candidate coverage only: Gmail search is not proof of complete spend. No arbitrary query input. */
export const PROCUREMENT_QUERY =
  '{subject:invoice subject:receipt subject:order subject:shipment subject:shipped subject:credit subject:refund subject:cancelled subject:canceled subject:bill filename:pdf} -in:sent -in:drafts -in:spam -in:trash';

async function jsonBody(
  response: Response,
  maxBytes: number,
  consume: (bytes: number) => void,
  signal: AbortSignal,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new GmailReadError('invalid_response');
  let size = 0;
  const chunks: Uint8Array[] = [];
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      consume(part.value.byteLength);
      if (size > maxBytes) {
        await reader.cancel();
        throw new GmailReadError('limit');
      }
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof GmailReadError) throw error;
    throw new GmailReadError('invalid_response');
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

/** Required access callback reloads P31/P14 authorization before EVERY request/retry. */
export function createGmailReader(
  binding: GmailBinding,
  access: (binding: GmailBinding) => Promise<string>,
  options: {
    fetch?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    maxRequests?: number;
    maxBytes?: number;
    maxDurationMs?: number;
    clock?: () => number;
  } = {},
) {
  if (
    !z.uuid().safeParse(binding.organizationId).success ||
    !z.uuid().safeParse(binding.connectionId).success ||
    !z.email().safeParse(binding.mailbox).success
  )
    throw new GmailReadError('forbidden');
  const ownedBinding = Object.freeze({ ...binding });
  const maxRequests = options.maxRequests ?? 100;
  const maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
  const maxDurationMs = options.maxDurationMs ?? 60000;
  if (!Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 100)
    throw new GmailReadError('limit');
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > 64 * 1024 * 1024 ||
    !Number.isSafeInteger(maxDurationMs) ||
    maxDurationMs < 1 ||
    maxDurationMs > 60000
  )
    throw new GmailReadError('limit');
  const clock = options.clock ?? (() => performance.now());
  const started = clock();
  let expired = false;
  const remaining = () => {
    const elapsed = clock() - started;
    if (expired || !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= maxDurationMs)
      throw new GmailReadError('limit');
    return maxDurationMs - elapsed;
  };
  let consumedBytes = 0;
  const consume = (bytes: number) => {
    consumedBytes += bytes;
    remaining();
    if (consumedBytes > maxBytes) throw new GmailReadError('limit');
  };
  async function bounded<T>(
    run: (signal: AbortSignal) => Promise<T>,
    cap = maxDurationMs,
  ): Promise<T> {
    const available = remaining();
    const ms = Math.min(cap, available);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const code = available <= cap ? 'limit' : 'unavailable';
        if (code === 'limit') expired = true;
        reject(new GmailReadError(code));
        controller.abort();
      }, ms);
    });
    try {
      const result = await Promise.race([run(controller.signal), timeout]);
      remaining();
      return result;
    } finally {
      clearTimeout(timer);
    }
  }
  let requests = 0;
  const getResponse = async (
    path: string,
    params: URLSearchParams = new URLSearchParams(),
    bytes = 1048576,
  ): Promise<unknown> => {
    const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/' + path);
    url.search = params.toString();
    for (let attempt = 0; attempt < 3; attempt++) {
      remaining();
      if (consumedBytes >= maxBytes) throw new GmailReadError('limit');
      if (++requests > maxRequests) throw new GmailReadError('limit');
      let token: string;
      try {
        token = await bounded(() => access(ownedBinding));
      } catch (error) {
        if (error instanceof GmailReadError) throw error;
        throw new GmailReadError(
          error instanceof GmailError && error.code === 'forbidden'
            ? 'forbidden'
            : error instanceof GmailError && error.code === 'needs_reauth'
              ? 'needs_reauth'
              : 'unavailable',
        );
      }
      if (!token) throw new GmailReadError('needs_reauth');
      let res: Response;
      let data: unknown;
      try {
        res = await bounded(async (signal) => {
          const response = await (options.fetch ?? fetch)(url, {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
            cache: 'no-store',
            redirect: 'error',
            signal,
          });
          if (response.ok) data = await jsonBody(response, bytes, consume, signal);
          return response;
        }, 15000);
      } catch (error) {
        if (error instanceof GmailReadError) throw error;
        throw new GmailReadError('unavailable');
      }
      if (res.ok) return data;
      const status = res.status;
      const retry = res.headers.get('retry-after');
      await bounded(() => res.body?.cancel() ?? Promise.resolve());
      if ((status === 429 || status >= 500) && attempt < 2) {
        const seconds =
          retry && /^\d+$/.test(retry)
            ? Number(retry) * 1000
            : retry
              ? Date.parse(retry) - (options.now ?? Date.now)()
              : NaN;
        // Do not retry before a provider-mandated long wait; let P14 reschedule visibly.
        if (Number.isFinite(seconds) && seconds > 30000) throw new GmailReadError('unavailable');
        const delay = Number.isFinite(seconds) ? Math.max(0, seconds) : 250 * 2 ** attempt;
        if (delay >= remaining()) throw new GmailReadError('limit');
        recordRestockMetric({
          stage: 'gmail_request',
          outcome: 'retry',
          durationMs: 0,
          requests,
          bytes: consumedBytes,
        });
        await bounded(() =>
          (options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(delay),
        );
        continue;
      }
      throw new GmailReadError(
        status === 404
          ? 'missing'
          : status === 401
            ? 'needs_reauth'
            : status === 403
              ? 'forbidden'
              : status === 429 || status >= 500
                ? 'unavailable'
                : 'invalid_response',
      );
    }
    throw new GmailReadError('unavailable');
  };
  const get: typeof getResponse = async (...args) => {
    const start = performance.now();
    try {
      const data = await getResponse(...args);
      recordRestockMetric({
        stage: 'gmail_request',
        outcome: 'success',
        durationMs: performance.now() - start,
        requests,
        bytes: consumedBytes,
      });
      return data;
    } catch (error) {
      recordRestockMetric({
        stage: 'gmail_request',
        outcome:
          error instanceof GmailReadError
            ? error.code === 'invalid_response'
              ? 'invalid'
              : error.code
            : 'unavailable',
        durationMs: performance.now() - start,
        requests,
        bytes: consumedBytes,
      });
      throw error;
    }
  };
  function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
    const result = schema.safeParse(raw);
    if (!result.success) throw new GmailReadError('invalid_response');
    return result.data;
  }
  return {
    binding: ownedBinding,
    async profile() {
      return parse(
        z.object({ emailAddress: z.email(), historyId: historyIdSchema }),
        await get('profile'),
      );
    },
    async list(start: number, end: number, folder: 'inbox' | 'all_mail', cursor: string | null) {
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start >= end ||
        end - start > 91 * 86400000
      )
        throw new GmailReadError('limit');
      const params = new URLSearchParams({
        maxResults: '100',
        includeSpamTrash: 'false',
        q: `after:${Math.floor(start / 1000) - 1} before:${Math.ceil(end / 1000) + 1} ${PROCUREMENT_QUERY}`,
      });
      if (folder === 'inbox') params.set('labelIds', 'INBOX');
      if (cursor) params.set('pageToken', parse(pageToken, cursor)!);
      return parse(messagePage, await get('messages', params));
    },
    async history(start: string, cursor: string | null) {
      const params = new URLSearchParams({
        maxResults: '100',
        startHistoryId: parse(historyIdSchema, start),
      });
      if (cursor) params.set('pageToken', parse(pageToken, cursor)!);
      return parse(historyPage, await get('history', params));
    },
    metadata(id: string) {
      const params = new URLSearchParams({ format: 'metadata' });
      for (const name of ['Subject', 'From', 'Date', 'Message-ID'])
        params.append('metadataHeaders', name);
      return get('messages/' + parse(gmailIdSchema, id), params);
    },
    message(id: string) {
      return get(
        'messages/' + parse(gmailIdSchema, id),
        new URLSearchParams({ format: 'full' }),
        36 * 1024 * 1024,
      );
    },
    attachment(messageId: string, id: string) {
      return get(
        'messages/' +
          parse(gmailIdSchema, messageId) +
          '/attachments/' +
          encodeURIComponent(parse(attachmentIdSchema, id)),
        new URLSearchParams(),
        36 * 1024 * 1024,
      );
    },
  };
}
export type GmailReader = ReturnType<typeof createGmailReader>;
export function assertGmailReaderScope(binding: GmailBinding, reader: GmailReader) {
  if (
    reader.binding.organizationId !== binding.organizationId ||
    reader.binding.connectionId !== binding.connectionId ||
    reader.binding.mailbox !== binding.mailbox
  )
    throw new GmailReadError('forbidden');
}
