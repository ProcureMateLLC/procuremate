import { MOBILE_API_VERSION, MOBILE_API_VERSION_HEADER } from '@procuremate/shared-types';
import { isAuthRetryableFetchError, type AuthError, type Session } from '@supabase/supabase-js';

import { readNativeRuntimeConfig } from '../../config/native-runtime';
import {
  AuthSessionEndingError,
  authStorageMutationMutex,
  type AuthMutex,
} from '../auth/auth-mutex';
import { ApiAbortError, type ApiProblem, throwIfAborted } from './envelope';

const REQUEST_ID_HEADER = 'x-request-id';
const IDEMPOTENCY_HEADER = 'x-client-request-id';
const mutationMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export type AuthorizedFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

type AuthorizedSession = Readonly<{
  accessToken: string;
  userId: string;
}>;

export type AuthorizedTransportDependencies = Readonly<{
  apiBaseUrl: string;
  authStorageMutation: AuthMutex;
  createRequestId: () => string;
  fetch: AuthorizedFetch;
  isOnline: () => boolean;
  readAuthorizedSession: () => Promise<AuthorizedSession | null>;
  refreshAuthorizedSession: () => Promise<AuthorizedSession | null>;
}>;

type AuthorizedRequestOptions = Readonly<{
  body?: BodyInit;
  headers?: HeadersInit;
  idempotencyKey?: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  signal?: AbortSignal;
  timeoutMs?: number;
}>;

export interface AuthorizedTransport {
  request(path: string, options?: AuthorizedRequestOptions): Promise<AuthorizedResponseLease>;
}

export type AuthorizedResponseLease = Readonly<{
  dispose: () => void;
  race: <T>(operation: Promise<T>) => Promise<T>;
  response: Response;
  signal: AbortSignal;
  throwIfAborted: () => void;
}>;

export function createAuthorizedTransport(
  dependencies: AuthorizedTransportDependencies,
): AuthorizedTransport {
  return {
    request: async (path, options = {}) => {
      const endpoint = resolveApiEndpoint(path, dependencies.apiBaseUrl);
      throwIfAborted(options.signal);
      if (!dependencies.isOnline()) throw offlineBeforeSendProblem();

      const abort = createRequestAbort(options.signal, options.timeoutMs);
      try {
        const method = options.method ?? 'GET';
        const requestId = dependencies.createRequestId();
        const idempotencyKey = mutationMethods.has(method)
          ? (options.idempotencyKey ?? dependencies.createRequestId())
          : null;
        const session = await abort.race(readSession(dependencies.readAuthorizedSession));
        abort.throwIfAborted();
        if (session === null) throw unauthorizedProblem();

        let response = await performFetch(dependencies, endpoint, options, {
          abort,
          idempotencyKey,
          method,
          requestId,
          token: session.accessToken,
        });
        abort.throwIfAborted();

        if (response.status === 401) {
          const refreshedSession = await abort.race(
            readSession(() =>
              dependencies.authStorageMutation.runMutationExclusive(async (guard) => {
                abort.throwIfAborted();
                const refreshedSession = await dependencies.refreshAuthorizedSession();
                abort.throwIfAborted();
                guard.assertCurrent();
                return refreshedSession;
              }),
            ),
          );
          abort.throwIfAborted();
          if (refreshedSession === null || refreshedSession.userId !== session.userId) {
            throw unauthorizedProblem();
          }
          response = await performFetch(dependencies, endpoint, options, {
            abort,
            idempotencyKey,
            method,
            requestId,
            token: refreshedSession.accessToken,
          });
          abort.throwIfAborted();
        }

        return {
          dispose: abort.dispose,
          race: abort.race,
          response,
          signal: abort.signal,
          throwIfAborted: abort.throwIfAborted,
        };
      } catch (error) {
        abort.dispose();
        throw error;
      }
    },
  };
}

export function createDefaultAuthorizedTransport(
  fetch: AuthorizedFetch = globalThis.fetch,
): AuthorizedTransport {
  const runtimeConfig = readNativeRuntimeConfig();
  return createAuthorizedTransport({
    apiBaseUrl: runtimeConfig.EXPO_PUBLIC_API_BASE_URL,
    authStorageMutation: authStorageMutationMutex,
    createRequestId,
    fetch,
    readAuthorizedSession: async () => {
      const { authClient } = await import('../auth/client');
      return toAuthorizedSession(await authClient.auth.getSession());
    },
    isOnline,
    refreshAuthorizedSession: async () => {
      const { authClient } = await import('../auth/client');
      return toAuthorizedSession(await authClient.auth.refreshSession());
    },
  });
}

export function toAuthorizedSession({
  data,
  error,
}: Readonly<{
  data: { session: Session | null };
  error: AuthError | null;
}>): AuthorizedSession | null {
  // A failed refresh does not establish that the saved session is gone.
  if (error !== null) throw error;
  return data.session === null
    ? null
    : { accessToken: data.session.access_token, userId: data.session.user.id };
}

async function performFetch(
  dependencies: AuthorizedTransportDependencies,
  endpoint: string,
  options: AuthorizedRequestOptions,
  request: Readonly<{
    abort: RequestAbort;
    idempotencyKey: string | null;
    method: string;
    requestId: string;
    token: string;
  }>,
): Promise<Response> {
  const headers = new Headers(options.headers);
  headers.set('Authorization', `Bearer ${request.token}`);
  headers.set(MOBILE_API_VERSION_HEADER, String(MOBILE_API_VERSION));
  headers.set(REQUEST_ID_HEADER, request.requestId);
  if (request.idempotencyKey === null) headers.delete(IDEMPOTENCY_HEADER);
  else headers.set(IDEMPOTENCY_HEADER, request.idempotencyKey);

  try {
    return await request.abort.race(
      dependencies.fetch(endpoint, {
        body: options.body,
        headers,
        method: request.method,
        signal: request.abort.signal,
      }),
    );
  } catch {
    request.abort.throwIfAborted();
    throw offlineProblem();
  }
}

type RequestAbort = Readonly<{
  dispose: () => void;
  race: <T>(operation: Promise<T>) => Promise<T>;
  signal: AbortSignal;
  throwIfAborted: () => void;
}>;

function createRequestAbort(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): RequestAbort {
  const controller = new AbortController();
  let reason: 'caller' | 'timeout' | null = null;
  let rejectCancellation: (problem: ApiAbortError | ApiProblem) => void = () => undefined;
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject;
  });
  void cancellation.catch(() => undefined);
  const chooseReason = (nextReason: 'caller' | 'timeout') => {
    if (reason !== null) return;
    reason = nextReason;
    controller.abort();
    rejectCancellation(problemForAbortReason(nextReason));
  };
  const abortForCaller = () => chooseReason('caller');
  callerSignal?.addEventListener('abort', abortForCaller, { once: true });
  if (callerSignal?.aborted === true) abortForCaller();

  const timeout =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          chooseReason('timeout');
        }, timeoutMs);

  return {
    dispose: () => {
      if (timeout !== undefined) clearTimeout(timeout);
      callerSignal?.removeEventListener('abort', abortForCaller);
    },
    race: <T>(operation: Promise<T>) => Promise.race([operation, cancellation]),
    signal: controller.signal,
    throwIfAborted: () => {
      if (reason !== null) throw problemForAbortReason(reason);
    },
  };
}

function problemForAbortReason(reason: 'caller' | 'timeout'): ApiAbortError | ApiProblem {
  if (reason === 'caller') return new ApiAbortError();
  return { kind: 'timeout', message: 'The request timed out' } satisfies ApiProblem;
}

async function readSession(
  read: () => Promise<AuthorizedSession | null>,
): Promise<AuthorizedSession | null> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof AuthSessionEndingError) throw error;
    // Before the request is sent, or after the server refused it with a 401:
    // either way nothing was done with it.
    if (isAuthRetryableFetchError(error)) throw offlineBeforeSendProblem();
    throw {
      kind: 'server',
      status: 0,
      message: 'ProcureMate could not read your secure session',
    } satisfies ApiProblem;
  }
}

function resolveApiEndpoint(path: string, apiBaseUrl: string): string {
  if (!path.startsWith('/') || path.startsWith('//')) throw incompatible(0);

  const rawPathname = path.split(/[?#]/, 1)[0] ?? '';
  if (
    rawPathname.includes('\\') ||
    /%(?:2f|5c)/i.test(rawPathname) ||
    /[\u0000-\u0020\u007f]/.test(rawPathname)
  ) {
    throw incompatible(0);
  }
  const hasDotSegment = rawPathname
    .split('/')
    .some((segment) => ['.', '..'].includes(segment.replace(/%2e/gi, '.')));
  if (hasDotSegment) throw incompatible(0);
  if (!isAuthorizedApiPath(rawPathname)) throw incompatible(0);

  const base = new URL(apiBaseUrl);
  const endpoint = new URL(path, base);
  if (endpoint.origin !== base.origin || !isAuthorizedApiPath(endpoint.pathname)) {
    throw incompatible(0);
  }
  return endpoint.toString();
}

const uuidPathSegment = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const chatThreadPath = new RegExp(`^/api/chat/threads/${uuidPathSegment}$`, 'i');
const chatProposalPath = new RegExp(
  `^/api/chat/proposals/${uuidPathSegment}/(?:confirm|cancel)$`,
  'i',
);

function isAuthorizedApiPath(pathname: string): boolean {
  if (pathname === '/api/mobile' || pathname.startsWith('/api/mobile/')) return true;
  if (pathname === '/api/chat/threads' || pathname === '/api/chat/turn') return true;
  // The AI-credit read the profile screen shows; a shared web route rather
  // than /api/mobile/** because the same numbers back the web billing panel.
  // Without this entry the transport refused its own loadAiUsage call before
  // it ever left the device.
  if (pathname === '/api/ai-usage') return true;
  // Invoice OCR is shared with the web add-item sheet, so it lives outside
  // /api/mobile/** too. `extractInvoiceFile` (lib/api/invoice-intake.ts) posts
  // here through this transport; without the entry the phone refused its own
  // call before it left the device.
  if (pathname === '/api/invoices/extract') return true;
  // "Search other stores" on the Buy landing (PM-541) is the web's own product
  // search, shared so both apps search the same stores the same way; the route
  // checks the mobile version header when the phone sends it. Without the entry
  // the transport refused the search before it left the device.
  if (pathname === '/api/buy/product-search') return true;
  return chatThreadPath.test(pathname) || chatProposalPath.test(pathname);
}

function createRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();

  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (character) => {
    const random = Math.floor(Math.random() * 16);
    const value = character === 'x' ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}

function isOnline(): boolean {
  return (
    !('navigator' in globalThis) ||
    !('onLine' in globalThis.navigator) ||
    globalThis.navigator.onLine
  );
}

function unauthorizedProblem(): ApiProblem {
  return { kind: 'unauthorized', status: 401, message: 'Please sign in to continue' };
}

// A failed fetch: the request may have reached the server before the drop.
function offlineProblem(): ApiProblem {
  return { kind: 'offline', message: 'You appear to be offline' };
}

function offlineBeforeSendProblem(): ApiProblem {
  return { kind: 'offline', message: 'You appear to be offline', notSent: true };
}

function incompatible(status: number): ApiProblem {
  return {
    kind: 'incompatible',
    status,
    message: 'This version of ProcureMate cannot read the server response',
  };
}
