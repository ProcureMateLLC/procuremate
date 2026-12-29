import {
  buildMobileInvoiceUploadObjectName,
  buildMobileShelfUploadObjectName,
  parseMobileInvoiceUploadReplayId,
  parseMobileShelfUploadReplayId,
  type MobileUploadTicket,
} from '@procuremate/shared-types';
import { File } from 'expo-file-system';
import { z } from 'zod';

import { readNativeRuntimeConfig } from '../../config/native-runtime';
import type { MobileProductQueryScope } from '../query/query-key';
import { createDefaultAuthorizedTransport, type AuthorizedTransport } from './authorized-transport';
import { parseApiErrorResponse } from './client';
import { ApiAbortError, isApiProblem, type ApiProblem } from './envelope';

const REQUEST_TIMEOUT_MS = 15_000;
const uploadTicketSchema = z
  .object({
    bucket: z.string().min(1).max(100),
    key: z.string().min(1).max(512),
    token: z.string().min(1),
  })
  .strict();
const uploadTicketEnvelopeSchema = z
  .object({ ok: z.literal(true), data: uploadTicketSchema })
  .strict();

const uploadInputSchema = z.discriminatedUnion('resource', [
  z.object({ resource: z.literal('shelf-photo'), mime: z.literal('image/jpeg') }).strict(),
  z
    .object({
      resource: z.literal('invoice'),
      mime: z.enum(['application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/heif']),
    })
    .strict(),
]);

type MobileUploadResource = z.infer<typeof uploadInputSchema>['resource'];
type MobileUploadMime = z.infer<typeof uploadInputSchema>['mime'];

type MobileUploadCommon = Readonly<{
  byteSize: number;
  fileName: string;
  idempotencyKey: string;
  privateFilePath: string;
  scope: MobileProductQueryScope;
  signal?: AbortSignal;
}>;

export type MobileUploadInput = MobileUploadCommon & z.infer<typeof uploadInputSchema>;

export type CaptureUploadInput = MobileUploadCommon & Readonly<{ mime: 'image/jpeg' }>;
export type InvoiceUploadInput = MobileUploadCommon &
  Readonly<{
    mime: 'application/pdf' | 'image/jpeg' | 'image/png' | 'image/heic' | 'image/heif';
  }>;

export type CaptureUploadProblem =
  | Readonly<{ kind: 'invalid_file'; message: string }>
  | Readonly<{ kind: 'upload_interrupted'; message: string }>
  | Readonly<{ kind: 'storage'; message: string; status: number }>;

type FileInfo = Readonly<{ byteSize: number; exists: boolean }>;
type DirectUpload = (
  input: Readonly<{
    mime: MobileUploadMime;
    privateFilePath: string;
    replayId: string;
    signal?: AbortSignal;
    ticket: MobileUploadTicket;
  }>,
) => Promise<void>;

type UploadClientDependencies = Readonly<{
  directUpload: DirectUpload;
  readFile: (privateFilePath: string) => Promise<FileInfo>;
  transport: AuthorizedTransport;
  uploadTimeoutMs?: number;
}>;

export function createUploadClient({
  directUpload,
  readFile,
  transport,
  uploadTimeoutMs = 5 * 60_000,
}: UploadClientDependencies) {
  const upload = async (
    input: MobileUploadInput,
  ): Promise<Pick<MobileUploadTicket, 'bucket' | 'key'>> => {
    assertUploadInput(input);
    const file = await readPrivateFile(readFile, input.privateFilePath);
    if (!file.exists || file.byteSize !== input.byteSize) throw invalidFile();

    const lease = await transport.request('/api/mobile/uploads/sign', {
      body: JSON.stringify({
        byte_size: input.byteSize,
        file_name: input.fileName,
        mime: input.mime,
        resource: input.resource,
      }),
      headers: { 'Content-Type': 'application/json' },
      idempotencyKey: input.idempotencyKey,
      method: 'POST',
      signal: input.signal,
      timeoutMs: REQUEST_TIMEOUT_MS,
    });

    let ticket: MobileUploadTicket;
    try {
      if (!lease.response.ok) return await lease.race(parseApiErrorResponse(lease.response));
      const body = await lease.race(readJson(lease.response));
      const envelope = uploadTicketEnvelopeSchema.safeParse(body);
      if (!envelope.success || !ticketMatchesInput(envelope.data.data, input)) {
        throw incompatible(lease.response.status);
      }
      ticket = envelope.data.data;
    } catch (error) {
      lease.throwIfAborted();
      throw error;
    } finally {
      lease.dispose();
    }

    const uploadAbort = createUploadAbort(input.signal, uploadTimeoutMs);
    try {
      await uploadAbort.race(
        directUpload({
          mime: input.mime,
          privateFilePath: input.privateFilePath,
          replayId: input.idempotencyKey,
          signal: uploadAbort.signal,
          ticket,
        }),
      );
      return { bucket: ticket.bucket, key: ticket.key };
    } catch (error) {
      uploadAbort.throwIfAborted();
      if (isApiProblem(error) || isCaptureUploadProblem(error)) throw error;
      throw {
        kind: 'upload_interrupted',
        message: 'The file upload was interrupted',
      } satisfies CaptureUploadProblem;
    } finally {
      uploadAbort.dispose();
    }
  };

  return {
    upload,
    uploadCapture: (input: CaptureUploadInput) => upload({ ...input, resource: 'shelf-photo' }),
    uploadInvoice: (input: InvoiceUploadInput) => upload({ ...input, resource: 'invoice' }),
  };
}

type ExpoUploadFile = Readonly<{
  exists: boolean;
  size: number;
  upload: (
    url: string,
    options: Readonly<{
      headers: Record<string, string>;
      httpMethod: 'PUT';
      mimeType: string;
      sessionType: 'foreground';
      signal?: AbortSignal;
    }>,
  ) => Promise<Readonly<{ status: number }>>;
}>;

export function createExpoDirectUploader({
  createFile,
  supabaseUrl,
}: Readonly<{
  createFile: (privateFilePath: string) => ExpoUploadFile;
  supabaseUrl: string;
}>): DirectUpload {
  const storageBase = new URL('/storage/v1/', supabaseUrl);

  return async ({ mime, privateFilePath, replayId, signal, ticket }) => {
    const file = createFile(privateFilePath);
    if (!file.exists || !Number.isSafeInteger(file.size) || file.size <= 0) throw invalidFile();

    const encodedPath = [ticket.bucket, ...ticket.key.split('/')]
      .map((segment) => encodeURIComponent(segment))
      .join('/');
    const endpoint = new URL(`object/upload/sign/${encodedPath}`, storageBase);
    endpoint.searchParams.set('token', ticket.token);
    const result = await file.upload(endpoint.toString(), {
      headers: {
        'cache-control': 'max-age=3600',
        'content-type': mime,
        'x-upsert': 'false',
      },
      httpMethod: 'PUT',
      mimeType: mime,
      sessionType: 'foreground',
      signal,
    });
    const expectedReplayObject =
      parseMobileShelfUploadReplayId(replayId) !== null
        ? buildMobileShelfUploadObjectName(replayId)
        : parseMobileInvoiceUploadReplayId(replayId) !== null
          ? buildMobileInvoiceUploadObjectName(replayId)
          : null;
    const exactReplayConflict =
      result.status === 409 &&
      expectedReplayObject !== null &&
      ticket.key.split('/').at(-1) === expectedReplayObject;
    if (!exactReplayConflict && (result.status < 200 || result.status >= 300)) {
      throw {
        kind: 'storage',
        message: 'The storage service rejected the file upload',
        status: result.status,
      } satisfies CaptureUploadProblem;
    }
  };
}

function assertUploadInput(input: MobileUploadInput): void {
  const parsed = uploadInputSchema.safeParse({ resource: input.resource, mime: input.mime });
  if (
    !parsed.success ||
    !Number.isSafeInteger(input.byteSize) ||
    input.byteSize <= 0 ||
    input.fileName.trim() === '' ||
    input.fileName.length > 255 ||
    replayByteSize(input.resource, input.idempotencyKey) !== input.byteSize ||
    input.scope.userId.trim() === '' ||
    input.scope.organizationId.trim() === ''
  ) {
    throw invalidFile();
  }
}

async function readPrivateFile(
  readFile: UploadClientDependencies['readFile'],
  privateFilePath: string,
): Promise<FileInfo> {
  try {
    return await readFile(privateFilePath);
  } catch {
    throw invalidFile();
  }
}

function ticketMatchesInput(ticket: MobileUploadTicket, input: MobileUploadInput): boolean {
  if (!isWellFormedKey(ticket.key)) return false;
  const parts = ticket.key.split('/');
  if (input.resource === 'shelf-photo') {
    return (
      ticket.bucket === 'org-uploads' &&
      parts.length === 4 &&
      parts[0] === input.scope.organizationId &&
      parts[1] === input.scope.userId &&
      parts[2] === 'scans' &&
      parts[3] === buildMobileShelfUploadObjectName(input.idempotencyKey)
    );
  }
  return (
    ticket.bucket === 'invoices' &&
    parts.length === 5 &&
    parts[0] === 'org' &&
    parts[1] === input.scope.organizationId &&
    parts[2] === 'mobile' &&
    parts[3] === input.scope.userId &&
    parts[4] === buildMobileInvoiceUploadObjectName(input.idempotencyKey)
  );
}

function replayByteSize(resource: MobileUploadResource, replayId: string): number | null {
  return resource === 'shelf-photo'
    ? (parseMobileShelfUploadReplayId(replayId)?.byteSize ?? null)
    : (parseMobileInvoiceUploadReplayId(replayId)?.byteSize ?? null);
}

function createUploadAbort(callerSignal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  let reason: 'caller' | 'timeout' | null = null;
  let rejectAbort: (problem: ApiProblem | Error) => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  void aborted.catch(() => undefined);
  const abort = (next: 'caller' | 'timeout') => {
    if (reason !== null) return;
    reason = next;
    controller.abort();
    rejectAbort(
      next === 'timeout'
        ? ({ kind: 'timeout', message: 'The upload timed out' } satisfies ApiProblem)
        : new ApiAbortError(),
    );
  };
  const callerAbort = () => abort('caller');
  callerSignal?.addEventListener('abort', callerAbort, { once: true });
  if (callerSignal?.aborted) callerAbort();
  const timeout = setTimeout(() => abort('timeout'), timeoutMs);
  return {
    dispose: () => {
      clearTimeout(timeout);
      callerSignal?.removeEventListener('abort', callerAbort);
    },
    race: <T>(operation: Promise<T>) => Promise.race([operation, aborted]),
    signal: controller.signal,
    throwIfAborted: () => {
      if (reason === 'timeout')
        throw { kind: 'timeout', message: 'The upload timed out' } satisfies ApiProblem;
      if (reason === 'caller') throw new ApiAbortError();
    },
  };
}

function isWellFormedKey(key: string): boolean {
  if (
    key.includes('\\') ||
    key.includes('\0') ||
    /%(?:2e|2f|5c)/i.test(key) ||
    /[\u0000-\u001f\u007f]/.test(key)
  ) {
    return false;
  }
  return key.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw incompatible(response.status);
  }
}

function invalidFile(): CaptureUploadProblem {
  return { kind: 'invalid_file', message: 'The selected file is unavailable or invalid' };
}

function incompatible(status: number): ApiProblem {
  return {
    kind: 'incompatible',
    status,
    message: 'This version of ProcureMate cannot read the server response',
  };
}

function isCaptureUploadProblem(value: unknown): value is CaptureUploadProblem {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    ['invalid_file', 'upload_interrupted', 'storage'].includes(String(value.kind))
  );
}

let defaultUploadClient: ReturnType<typeof createUploadClient> | null = null;

function getDefaultUploadClient(): ReturnType<typeof createUploadClient> {
  if (defaultUploadClient !== null) return defaultUploadClient;
  defaultUploadClient = createUploadClient({
    directUpload: createExpoDirectUploader({
      createFile: (privateFilePath) => new File(privateFilePath),
      supabaseUrl: readNativeRuntimeConfig().EXPO_PUBLIC_SUPABASE_URL,
    }),
    readFile: async (privateFilePath) => {
      const file = new File(privateFilePath);
      return { byteSize: file.size, exists: file.exists };
    },
    transport: createDefaultAuthorizedTransport(),
  });
  return defaultUploadClient;
}

export function uploadCapture(input: CaptureUploadInput) {
  return getDefaultUploadClient().uploadCapture(input);
}

export function uploadInvoice(input: InvoiceUploadInput) {
  return getDefaultUploadClient().uploadInvoice(input);
}
