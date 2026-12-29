import { describe, it, expect } from 'vitest';
import {
  sanitizeToolError,
  describeChatFailure,
  writeFailureMessage,
  ToolError,
} from '../sanitize';
import { UPSTREAM_AUTH_MESSAGE } from '@/lib/api/upstream-auth';

describe('sanitizeToolError', () => {
  it('trusts a ToolError category over its message wording', () => {
    // The builder said "not found"; the message happens to contain "invalid",
    // which the keyword heuristic would otherwise pick.
    expect(sanitizeToolError(new ToolError('not found', 'No vendor with that (invalid) id'))).toBe(
      'not found',
    );
  });

  it('maps "forbidden: capability" to permission denied', () => {
    expect(sanitizeToolError(new Error('forbidden: capability'))).toBe('permission denied');
  });

  it('maps "not found" and 404-shaped messages to not found', () => {
    expect(sanitizeToolError(new Error('rec not found'))).toBe('not found');
    expect(sanitizeToolError(new Error('item with id abc does not exist'))).toBe('not found');
  });

  it('maps Zod-shaped validation errors to invalid input', () => {
    expect(sanitizeToolError(new Error('Invalid input: expected string'))).toBe('invalid input');
    expect(sanitizeToolError(new Error('Validation failed'))).toBe('invalid input');
  });

  it('falls through to temporary failure', () => {
    expect(sanitizeToolError(new Error('duplicate key violates constraint xyz_idx'))).toBe(
      'temporary failure',
    );
    expect(sanitizeToolError('connection reset')).toBe('temporary failure');
    expect(sanitizeToolError(null)).toBe('temporary failure');
  });
});

describe('writeFailureMessage', () => {
  it('surfaces a ToolError detail on the receipt, capitalised', () => {
    expect(
      writeFailureMessage(
        new ToolError(
          'invalid input',
          "sysco is on recommendations or orders, so it can't be removed",
        ),
      ),
    ).toBe("Sysco is on recommendations or orders, so it can't be removed");
  });

  it('collapses whitespace and caps a ToolError detail like the RPC allowlist path', () => {
    const detail = `too   long ${'x'.repeat(200)}`;
    const shown = writeFailureMessage(new ToolError('invalid input', detail));
    expect(shown.startsWith('Too long ')).toBe(true);
    expect(shown.length).toBe(160);
  });

  it('falls back to the category when a ToolError carries no usable detail', () => {
    expect(writeFailureMessage(new ToolError('not found', '   '))).toBe('not found');
  });

  it('still collapses a raw driver error to its category', () => {
    expect(writeFailureMessage(new Error('duplicate key violates constraint xyz_idx'))).toBe(
      'temporary failure',
    );
  });
});

describe('describeChatFailure', () => {
  const UNAVAILABLE = 'Argus is temporarily unavailable. Please try again in a moment.';

  function httpError(status: number): Error {
    const e = new Error(`http ${status}`);
    (e as { status?: number }).status = status;
    return e;
  }

  it('treats an auth failure as non-retryable, NOT "invalid input"', () => {
    // The original bug: a 401 "API key is invalid." surfaced as "invalid input",
    // blaming the user for a backend fault. It must still never say that.
    // It also must not say "try again" — rejected credentials cannot be retried
    // into working, so this now shares fromError's wording via
    // isUpstreamAuthRejection rather than the generic transient message.
    const authErr = new Error('401 authentication_error: API key is invalid.');
    (authErr as { status?: number }).status = 401;
    expect(describeChatFailure(authErr)).toBe(UPSTREAM_AUTH_MESSAGE);
    expect(describeChatFailure(authErr)).not.toContain('invalid input');
    expect(describeChatFailure(authErr)).not.toMatch(/try again/i);
  });

  it('still treats a transient infra failure as retryable', () => {
    // The distinction that matters: an outage IS worth retrying, a bad key is not.
    expect(describeChatFailure(new Error('model is overloaded'))).toBe(UNAVAILABLE);
  });

  it.each([429, 500, 503])('maps status %i to temporarily unavailable', (s) => {
    expect(describeChatFailure(httpError(s))).toBe(UNAVAILABLE);
  });

  it('maps overloaded / rate-limit / transport messages to temporarily unavailable', () => {
    expect(describeChatFailure(new Error('model is overloaded'))).toBe(UNAVAILABLE);
    expect(describeChatFailure(new Error('rate limit exceeded'))).toBe(UNAVAILABLE);
    expect(describeChatFailure(new Error('fetch failed'))).toBe(UNAVAILABLE);
  });

  it('gives a generic retry message for other failures', () => {
    expect(describeChatFailure(new Error('something odd'))).toBe(
      "Argus couldn't finish that — please try again.",
    );
  });
});
