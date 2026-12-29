import { z } from 'zod';

import {
  createAuthorizedTransport,
  createDefaultAuthorizedTransport,
  type AuthorizedTransport,
  type AuthorizedTransportDependencies,
} from './authorized-transport';
import { apiErrorEnvelopeSchema, type ApiProblem } from './envelope';

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export type ApiClientDependencies = AuthorizedTransportDependencies;

export type ApiRequestOptions = Readonly<{
  body?: unknown;
  idempotencyKey?: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Optional metadata after the success envelope has passed its schema. */
  onResponseHeaders?: (headers: Headers) => void;
}>;

type ApiReadOptions = Readonly<{ signal?: AbortSignal }>;

export interface ApiClient {
  get<T>(path: string, schema: z.ZodType<T>, options?: ApiReadOptions): Promise<T>;
  post<T>(path: string, body: unknown, schema: z.ZodType<T>, idempotencyKey?: string): Promise<T>;
  put<T>(path: string, body: unknown, schema: z.ZodType<T>, idempotencyKey?: string): Promise<T>;
  patch<T>(path: string, body: unknown, schema: z.ZodType<T>, idempotencyKey?: string): Promise<T>;
  delete<T>(path: string, schema: z.ZodType<T>, idempotencyKey?: string): Promise<T>;
  request<T>(path: string, schema: z.ZodType<T>, options?: ApiRequestOptions): Promise<T>;
}

export function createApiClient(dependencies: ApiClientDependencies): ApiClient {
  return createApiClientWithTransport(createAuthorizedTransport(dependencies));
}

function createApiClientWithTransport(transport: AuthorizedTransport): ApiClient {
  const request = async <T>(
    path: string,
    schema: z.ZodType<T>,
    options: ApiRequestOptions = {},
  ): Promise<T> => {
    const method = options.method ?? 'GET';
    const lease = await transport.request(path, {
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      headers: { 'Content-Type': 'application/json' },
      idempotencyKey: options.idempotencyKey,
      method,
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });

    try {
      const data = await lease.race(parseResponse(lease.response, schema));
      options.onResponseHeaders?.(lease.response.headers);
      return data;
    } catch (error) {
      lease.throwIfAborted();
      throw error;
    } finally {
      lease.dispose();
    }
  };

  return {
    get: (path, schema, options) => request(path, schema, options),
    post: (path, body, schema, idempotencyKey) =>
      request(path, schema, { body, idempotencyKey, method: 'POST' }),
    put: (path, body, schema, idempotencyKey) =>
      request(path, schema, { body, idempotencyKey, method: 'PUT' }),
    patch: (path, body, schema, idempotencyKey) =>
      request(path, schema, { body, idempotencyKey, method: 'PATCH' }),
    delete: (path, schema, idempotencyKey) =>
      request(path, schema, { idempotencyKey, method: 'DELETE' }),
    request,
  };
}

async function parseResponse<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  if (!response.ok) return parseApiErrorResponse(response);
  const json = await readResponseJson(response);

  const envelope = zSuccessEnvelope(schema).safeParse(json);
  if (!envelope.success) throw incompatible(response.status);
  return envelope.data.data;
}

export async function parseApiErrorResponse(response: Response): Promise<never> {
  if (response.ok) throw incompatible(response.status);
  const json = await readResponseJson(response);

  const envelope = apiErrorEnvelopeSchema.safeParse(json);
  if (!envelope.success) throw incompatible(response.status);
  const { code, message } = envelope.data.error;

  if (response.status === 401) {
    throw { kind: 'unauthorized', status: 401, message } satisfies ApiProblem;
  }
  if (response.status === 403) {
    throw { kind: 'forbidden', status: 403, message, code } satisfies ApiProblem;
  }
  if (response.status === 402) {
    throw { kind: 'locked', status: 402, message } satisfies ApiProblem;
  }
  if (response.status === 404) {
    throw { kind: 'not_found', status: 404, message } satisfies ApiProblem;
  }
  if (response.status === 422) {
    throw { kind: 'validation', status: 422, message, code } satisfies ApiProblem;
  }
  if (response.status === 409 && code === 'mobile_version') {
    throw { kind: 'incompatible', status: 409, message } satisfies ApiProblem;
  }
  if (response.status === 409) {
    throw { kind: 'conflict', status: 409, message, code } satisfies ApiProblem;
  }
  if (response.status === 429) {
    throw { kind: 'rate_limited', status: 429, message } satisfies ApiProblem;
  }
  throw (
    code === undefined
      ? { kind: 'server', status: response.status, message }
      : { kind: 'server', status: response.status, message, code }
  ) satisfies ApiProblem;
}

async function readResponseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw incompatible(response.status);
  }
}

function zSuccessEnvelope<T>(schema: z.ZodType<T>) {
  return z.object({ ok: z.literal(true), data: schema }).strict();
}

function incompatible(status: number): ApiProblem {
  return {
    kind: 'incompatible',
    status,
    message: 'This version of ProcureMate cannot read the server response',
  };
}

let defaultClient: ApiClient | null = null;

function getDefaultClient(): ApiClient {
  if (defaultClient !== null) return defaultClient;
  defaultClient = createApiClientWithTransport(createDefaultAuthorizedTransport(globalThis.fetch));
  return defaultClient;
}

export function apiRequest<T>(
  path: string,
  schema: z.ZodType<T>,
  options?: ApiRequestOptions,
): Promise<T> {
  return getDefaultClient().request(path, schema, options);
}
