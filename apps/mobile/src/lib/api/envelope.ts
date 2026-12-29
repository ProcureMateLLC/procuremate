import { z } from 'zod';

export type ApiProblem =
  // `notSent` marks an offline found before the server did anything with the
  // request: no connection before sending, or a session that could not be
  // refreshed (before sending, or after the server refused it with a 401).
  // Without it the request may have reached the server before the connection
  // dropped, so checkout cannot promise nothing was sent.
  | { kind: 'offline'; message: string; notSent?: true }
  | { kind: 'timeout'; message: string }
  | ApiAbortError
  | { kind: 'unauthorized'; status: 401; message: string }
  // `code` distinguishes a refusal the person can act on from one they
  // cannot: `restock_unavailable` renders as coming-soon, `capability_disabled`
  // as update-the-app, a bare forbidden as "you can't do that".
  | { kind: 'forbidden'; status: 403; message: string; code?: string }
  | { kind: 'locked'; status: 402; message: string }
  | { kind: 'not_found'; status: 404; message: string }
  | { kind: 'validation'; status: 422; message: string; code?: string }
  // A 409 is two different things: `already_reviewed` means someone else
  // settled the record (done, not failed), while a bare `conflict` is an RPC
  // refusing the write itself ("removal exceeds quantity on hand"). Screens
  // branch on the code; without it they cannot tell the two apart.
  | { kind: 'conflict'; status: 409; message: string; code?: string }
  // A 5xx is two different things too: `not_configured` and
  // `rate_limit_unavailable` are refusals made before anything happened, while
  // any other server failure may have happened after an order reached a store.
  // Checkout branches on the code; without it both read as "may be placed".
  | { kind: 'server'; status: number; message: string; code?: string }
  | {
      kind: 'rate_limited' | 'incompatible';
      status: number;
      message: string;
    };

export const apiErrorEnvelopeSchema = z
  .object({
    ok: z.literal(false),
    error: z
      .object({
        message: z.string(),
        code: z.string().optional(),
      })
      .strict(),
  })
  .strict();

export class ApiAbortError extends Error {
  readonly kind = 'aborted' as const;

  constructor() {
    super('Request was cancelled');
    this.name = 'AbortError';
  }
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new ApiAbortError();
}

export function isApiProblem(value: unknown): value is ApiProblem {
  if (typeof value !== 'object' || value === null || !('kind' in value)) return false;

  return [
    'offline',
    'timeout',
    'aborted',
    'unauthorized',
    'forbidden',
    'locked',
    'not_found',
    'validation',
    'conflict',
    'rate_limited',
    'server',
    'incompatible',
  ].includes(String(value.kind));
}
