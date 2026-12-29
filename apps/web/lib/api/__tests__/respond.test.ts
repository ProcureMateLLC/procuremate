import { describe, expect, it, vi, beforeEach } from 'vitest';
import { ZodError } from 'zod';
import { UPSTREAM_QUOTA_MESSAGE, UpstreamQuotaError } from '@/lib/api/upstream-quota';
import {
  SESSION_UNAVAILABLE_MESSAGE,
  SessionUnavailableError,
} from '@/lib/auth/session-unavailable';

const captureException = vi.fn();
vi.mock('@sentry/nextjs', () => ({
  captureException: (...a: unknown[]) => captureException(...a),
}));
const error = vi.fn();
const warn = vi.fn();
vi.mock('@/lib/logger', () => ({
  logger: {
    error: (...a: unknown[]) => error(...a),
    warn: (...a: unknown[]) => warn(...a),
  },
}));

import {
  ok,
  fail,
  failInternal,
  fromError,
  fromRpcError,
  isRpcUserError,
  rpcUserSentence,
  INTERNAL_ERROR_MESSAGE,
} from '@/lib/api/respond';

it('returns a retryable envelope for unavailable session verification without leaking the cause', async () => {
  const response = fromError(new SessionUnavailableError(new Error('internal auth host details')));
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    ok: false,
    error: { message: SESSION_UNAVAILABLE_MESSAGE, code: 'session_unavailable' },
  });
});

/**
 * The envelope itself. `fromError` and `fromRpcError` were well covered; the two
 * functions that produce the shape every client parses were not tested at all —
 * they were only ever observed transitively through route tests, which assert
 * their own payloads rather than the envelope's structure.
 *
 * That matters because the envelope is a cross-process contract: the web app,
 * the Capacitor mobile app, and the Python on-site agent all destructure
 * `{ ok, data }` / `{ ok, error }`. A change here is a breaking change for
 * consumers that no TypeScript in this repo can see.
 */
describe('ok', () => {
  it('wraps data in the success envelope and defaults to 200', async () => {
    const res = ok({ id: 'abc', qty: 3 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { id: 'abc', qty: 3 } });
  });

  it('honors an explicit status without disturbing the envelope', async () => {
    const res = ok({ id: 'abc' }, { status: 201 });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ ok: true, data: { id: 'abc' } });
  });

  it('nests falsy and array payloads under `data` rather than spreading them', async () => {
    // A caller doing `ok([...])` must not produce a bare array — clients read
    // `body.data`, so a spread or a top-level array silently returns undefined
    // on every consumer at once.
    expect(await ok([1, 2]).json()).toEqual({ ok: true, data: [1, 2] });
    expect(await ok(null).json()).toEqual({ ok: true, data: null });
    expect(await ok(0).json()).toEqual({ ok: true, data: 0 });
  });
});

describe('fail', () => {
  it('produces the error envelope and defaults to 400', async () => {
    const res = fail('Nope');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: { message: 'Nope' } });
  });

  it('carries an explicit status and code', async () => {
    const res = fail('Inventory item not found', 404, 'not_found');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      ok: false,
      error: { message: 'Inventory item not found', code: 'not_found' },
    });
  });

  it('keeps the message nested under `error`, never at the top level', async () => {
    // The shape clients branch on. A top-level `message` would leave every
    // consumer reading `body.error.message` as undefined while the request
    // still looked like a well-formed failure.
    const body = (await fail('Unauthorized', 401).json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty('message');
    expect(body.ok).toBe(false);
    expect(body.error).toMatchObject({ message: 'Unauthorized' });
  });
});

describe('fromError', () => {
  beforeEach(() => {
    captureException.mockClear();
    error.mockClear();
    warn.mockClear();
  });

  it('captures + logs.error for an unexpected 500', () => {
    const res = fromError(new Error('boom'));
    expect(res.status).toBe(500);
    expect(captureException).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledOnce();
  });

  it('does NOT leak the raw error message (e.g. a secret) to the client', async () => {
    // Stripe's SDK throws messages like this when the secret key is rotated. The
    // raw text embeds the key fingerprint — it must never reach the browser.
    const raw = 'Expired API Key provided: sk_live_abc123••••••••••••••••WTaf';
    const res = fromError(new Error(raw));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { message: string; code: string } };
    expect(body.error.message).not.toContain('sk_live');
    expect(body.error.message).not.toContain(raw);
    // Positive check: it's the exact generic copy, not an empty/undefined body
    // that would still pass the "not.toContain" assertions above.
    expect(body.error.message).toBe(INTERNAL_ERROR_MESSAGE);
    expect(body.error.code).toBe('internal');
    // The full detail is still preserved server-side for debugging.
    expect(error).toHaveBeenCalledWith('api internal error', { error: expect.any(Error) });
    expect(captureException).toHaveBeenCalledOnce();
  });

  it('genericizes a non-Error / unknown thrown value at 500 (does not stringify it)', async () => {
    // A thrown string/object hits the fall-through branch — it must still be
    // captured and returned generic, never echoed back to the client.
    const res = fromError({ secret: 'sk_live_leak' });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { message: string; code: string } };
    expect(body.error.message).toBe(INTERNAL_ERROR_MESSAGE);
    expect(body.error.code).toBe('internal');
    expect(captureException).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledOnce();
  });

  it('does NOT capture a Zod validation error (422)', () => {
    const res = fromError(new ZodError([]));
    expect(res.status).toBe(422);
    expect(captureException).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });

  it('does NOT capture an Anthropic rate-limit error (429)', () => {
    const res = fromError(new Error('429 rate_limit_error'));
    expect(res.status).toBe(429);
    expect(captureException).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });

  it('maps exhausted upstream quota to a captured 503', async () => {
    const response = fromError(new UpstreamQuotaError());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: UPSTREAM_QUOTA_MESSAGE, code: 'upstream_quota' },
    });
    expect(captureException).toHaveBeenCalledOnce();
  });

  it('maps a raw provider quota error that no seam converted to the same 503', async () => {
    const response = fromError(
      new Error("This request exceeds your plan's set usage limit. Please upgrade your plan."),
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: UPSTREAM_QUOTA_MESSAGE, code: 'upstream_quota' },
    });
    expect(captureException).toHaveBeenCalledOnce();
  });

  it('maps an upstream auth rejection to 503 and does not tell the user to retry', async () => {
    // What the Anthropic SDK actually throws when ANTHROPIC_API_KEY is wrong.
    const raw = new Error(
      '401 {"type":"error","error":{"type":"authentication_error","message":"API key is invalid."}}',
    );
    const res = fromError(raw);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { message: string; code: string } };
    expect(body.error.code).toBe('upstream_auth');
    // A config fault is not transient — "try again" would be a dead end.
    expect(body.error.message).not.toMatch(/try again/i);
    // And it must never echo the provider's message, which can carry key detail.
    expect(body.error.message).not.toContain('API key');
    // Operators still need to know: this one IS reported.
    expect(captureException).toHaveBeenCalledOnce();
  });

  it('also catches OpenAI-shaped auth rejections, not just Anthropic', async () => {
    // The OpenAI fallback is live, and its 401 reads "Incorrect API key
    // provided: sk-…" — none of the Anthropic wire strings match it, so before
    // the shared predicate a rotated OPENAI_API_KEY still hit the "try again" 500.
    const res = fromError(new Error('OpenAI 401: Incorrect API key provided: sk-proj-abc'));
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { message: string; code: string } };
    expect(body.error.code).toBe('upstream_auth');
    expect(body.error.message).not.toContain('sk-proj');
  });

  it('does not claim a config fault for an ordinary server error', async () => {
    const res = fromError(new Error('duplicate key value violates unique constraint "x_pkey"'));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('internal');
  });

  it('failInternal returns a generic message and logs/captures the raw error', async () => {
    const raw = new Error('duplicate key value violates unique constraint "x_pkey"');
    const res = failInternal(raw);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { message: string; code: string } };
    expect(body.error.message).not.toContain('constraint');
    expect(body.error.message).toBe(INTERNAL_ERROR_MESSAGE);
    expect(body.error.code).toBe('internal');
    expect(error).toHaveBeenCalledWith('api internal error', { error: raw });
    expect(captureException).toHaveBeenCalledOnce();
  });

  it('failInternal honors a custom status code and stays generic for a non-Error value', async () => {
    const res = failInternal('boom', 502);
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { message: string; code: string } };
    expect(body.error.message).toBe(INTERNAL_ERROR_MESSAGE);
    expect(body.error.code).toBe('internal');
    expect(captureException).toHaveBeenCalledOnce();
  });

  /**
   * PM-510. PostgREST hands its error back as a PLAIN OBJECT (postgrest-js does
   * `error = JSON.parse(body)`; the `PostgrestError` class is only thrown under
   * `.throwOnError()`), and Sentry flags a captured non-Error as a SYNTHETIC
   * exception — for which it drops the exception type and titles the issue by the
   * crash-location function. Every SDK frame is node_modules, so that function was
   * always `failInternal`, collapsing ~87 call sites and every Postgres code into
   * one issue literally titled "failInternal". Capturing a real Error is what
   * restores the type, the title and per-fault grouping.
   */
  it('failInternal captures a PostgREST plain-object error as a real Error (PM-510)', () => {
    const pgError = {
      message: 'permission denied for table inventory_items',
      details: null,
      hint: null,
      code: '42501',
    };
    failInternal(pgError);
    expect(captureException).toHaveBeenCalledOnce();
    const [captured, context] = captureException.mock.calls[0] as [
      unknown,
      { tags?: Record<string, string>; extra?: Record<string, unknown> },
    ];
    // The crux: a real Error, so Sentry never marks the exception synthetic.
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).name).toBe('PostgrestError');
    expect((captured as Error).message).toBe('permission denied for table inventory_items');
    // A real Error gets no `extra.__serialized__`, so the fields the synthetic
    // event used to carry are re-attached by hand rather than lost in the trade.
    expect(context.tags).toEqual({ pg_code: '42501' });
    expect(context.extra).toEqual({ original: pgError });
  });

  it('failInternal still logs the RAW PostgREST object, keeping code/details/hint in stdout', () => {
    // `scrubMeta` walks a plain object field-by-field but reduces an Error to
    // `{ name, message, stack }` — wrapping the LOGGED value would silently drop
    // the Postgres code. Only the Sentry copy is wrapped.
    const pgError = { message: 'deadlock detected', details: 'd', hint: 'h', code: '40P01' };
    failInternal(pgError);
    expect(error).toHaveBeenCalledWith('api internal error', { error: pgError });
  });

  it('failInternal captures a real Error unchanged — no wrapping, no lost stack', () => {
    const raw = new TypeError('fetch failed');
    failInternal(raw);
    expect(captureException).toHaveBeenCalledWith(raw);
  });

  it('failInternal keeps a bare `{ message }` body readable', () => {
    // postgrest-js has two non-throwing paths that produce `{ message: body }`
    // with no code/details/hint (an unparseable response body). Those are not
    // PostgREST-shaped, but the body is still the most useful title we have.
    failInternal({ message: 'upstream connect error or disconnect/reset before headers' });
    const [captured] = captureException.mock.calls[0] as [unknown];
    expect((captured as Error).message).toBe(
      'upstream connect error or disconnect/reset before headers',
    );
  });

  it('failInternal keeps key-based grouping for a non-PostgREST object', () => {
    failInternal({ statusCode: 500, body: 'nope' });
    const [captured] = captureException.mock.calls[0] as [unknown];
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).name).toBe('NonError');
    expect((captured as Error).message).toBe('Object captured with keys: body, statusCode');
  });

  it("fromError's non-Error fallthrough also captures a real Error (PM-510)", () => {
    fromError({ message: 'boom', code: 'XX000', details: null, hint: null });
    const [captured] = captureException.mock.calls[0] as [unknown];
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).name).toBe('PostgrestError');
  });

  it('maps a malformed-JSON SyntaxError to 400 without paging Sentry', async () => {
    const res = fromError(new SyntaxError('Unexpected token < in JSON'));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('bad_json');
    expect(captureException).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('fromRpcError', () => {
  beforeEach(() => {
    captureException.mockClear();
    error.mockClear();
    warn.mockClear();
  });

  it('maps an `invalid:` RPC exception to 422 without paging Sentry (PM-364)', async () => {
    // The guest asked for a product not in the org catalogue — a validation
    // error, not a server crash. It must not 500 or burn the Sentry error budget.
    const res = fromRpcError({
      message: "invalid: that product is not in this organisation's catalogue",
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { message: string; code: string } };
    expect(body.error.code).toBe('invalid');
    // Prefix stripped, first letter capitalised — a clean, user-facing message.
    expect(body.error.message).toBe("That product is not in this organisation's catalogue");
    expect(captureException).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });

  it('maps a `forbidden:` RPC exception to 403 without paging Sentry', async () => {
    const res = fromRpcError({ message: 'forbidden: room not found or QR disabled' });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { message: string; code: string } };
    expect(body.error.code).toBe('forbidden');
    expect(body.error.message).toBe('Room not found or QR disabled');
    expect(captureException).not.toHaveBeenCalled();
  });

  it('maps a `not found:` RPC exception to 404 without paging Sentry', async () => {
    const res = fromRpcError({ message: 'not found: request' });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('not_found');
    expect(captureException).not.toHaveBeenCalled();
  });

  it('maps a `conflict:` RPC exception to 409 without paging Sentry', async () => {
    const res = fromRpcError({ message: 'conflict: review already rejected' });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { message: string; code: string } };
    expect(body.error).toEqual({
      message: 'Review already rejected',
      code: 'conflict',
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it('falls back to failInternal (500 + Sentry) for an unprefixed DB fault', async () => {
    // A raw Postgres error (e.g. a constraint violation) is a genuine server
    // fault — capture it, and never leak the raw message to the client.
    const res = fromRpcError({
      message: 'duplicate key value violates unique constraint "stock_requests_pkey"',
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { message: string; code: string } };
    expect(body.error.message).toBe(INTERNAL_ERROR_MESSAGE);
    expect(body.error.message).not.toContain('constraint');
    expect(body.error.code).toBe('internal');
    expect(captureException).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledOnce();
  });

  it('treats a null/empty message as a server fault, not a blank 422', () => {
    const res = fromRpcError({ message: null });
    expect(res.status).toBe(500);
    expect(captureException).toHaveBeenCalledOnce();
  });

  it('maps the per-line `invalid line:` prefix to 422 (freeform basket validation)', async () => {
    const res = fromRpcError({ message: 'invalid line: a name is required to request a new item' });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('invalid');
    expect(captureException).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });

  it('uses a safe fallback message for a prefix-only exception', async () => {
    const res = fromRpcError({ message: 'forbidden:' });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe('You cannot do that');
  });
});

describe('rpcUserSentence', () => {
  it('strips a known prefix and capitalises the sentence', () => {
    expect(rpcUserSentence('conflict: camera is already watching')).toBe(
      'Camera is already watching',
    );
    expect(rpcUserSentence('  invalid line: a name is required ')).toBe('A name is required');
    expect(rpcUserSentence('Forbidden: Only admins')).toBe('Only admins');
    expect(rpcUserSentence('not found: camera')).toBe('Camera');
  });

  it('is null for a fault, a missing message or a prefix with no sentence', () => {
    expect(rpcUserSentence('duplicate key value violates unique constraint "x"')).toBeNull();
    expect(rpcUserSentence('boom')).toBeNull();
    expect(rpcUserSentence(null)).toBeNull();
    expect(rpcUserSentence(undefined)).toBeNull();
    expect(rpcUserSentence('forbidden:')).toBeNull();
  });

  it('is exactly what fromRpcError sends for a refusal', async () => {
    for (const message of [
      'conflict: stock changed; count again',
      'invalid: count line',
      'not found: stock review',
    ]) {
      const body = (await fromRpcError({ message }).json()) as { error: { message: string } };
      expect(body.error.message).toBe(rpcUserSentence(message));
    }
  });
});

describe('isRpcUserError', () => {
  it('is true for controlled user-facing prefixes, false for a raw fault', () => {
    expect(isRpcUserError('invalid: that product is not stocked')).toBe(true);
    expect(isRpcUserError('forbidden: service role only')).toBe(true);
    expect(isRpcUserError('not found: request')).toBe(true);
    expect(isRpcUserError('conflict: already decided')).toBe(true);
    expect(isRpcUserError('invalid line: a name is required')).toBe(true);
    // A genuine Postgres fault carries no controlled prefix.
    expect(isRpcUserError('duplicate key value violates unique constraint "x"')).toBe(false);
    expect(isRpcUserError('invalid input syntax for type uuid: "soap"')).toBe(false);
    expect(isRpcUserError(null)).toBe(false);
    expect(isRpcUserError(undefined)).toBe(false);
  });
});
