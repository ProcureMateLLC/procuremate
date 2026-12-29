import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

vi.mock('@sentry/nextjs', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { logger } from '@/lib/logger';

/**
 * The guard for the stdout leak: `lib/logger.ts` used to write
 * JSON.stringify(entry) to console.* BEFORE any scrubbing, because
 * lib/observability/scrub.ts was wired only into Sentry's beforeSend /
 * beforeSendLog. Anything sensitive in `meta` therefore reached Vercel's log
 * drain in the clear. These tests fail against that version.
 */
// Typed explicitly rather than inferred from vi.spyOn: the inferred signature is
// loose enough that reading .mock.calls trips the no-unsafe-* rules.
let spy: MockInstance<(...args: unknown[]) => void>;

/** The logger emits exactly one JSON string per call; anything else is a bug. */
function lastLine(): string {
  const calls = spy.mock.calls;
  const first = calls[calls.length - 1]?.[0];
  return typeof first === 'string' ? first : '';
}

beforeEach(() => {
  // Swallow the line rather than letting it hit the test runner's stdout.
  spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  spy.mockRestore();
});

describe('logger — scrubbing happens before stdout', () => {
  it('redacts a sensitive key and never writes its value', () => {
    logger.info('inbound request', { authorization: 'Bearer sk-super-secret' });

    const line = lastLine();
    expect(line).toContain('[redacted]');
    expect(line).not.toContain('sk-super-secret');
  });

  it('redacts every key the Sentry hooks already treat as sensitive', () => {
    logger.info('multi', {
      cookie: 'session=abc',
      password: 'hunter2',
      access_token: 'at-123',
      refresh_token: 'rt-456',
      service_role: 'sr-789',
    });

    const line = lastLine();
    for (const secret of ['session=abc', 'hunter2', 'at-123', 'rt-456', 'sr-789']) {
      expect(line).not.toContain(secret);
    }
  });

  it('redacts sensitive keys nested inside a plain object', () => {
    logger.info('nested', { request: { headers: { authorization: 'Bearer deep-secret' } } });

    const line = lastLine();
    expect(line).not.toContain('deep-secret');
    expect(line).toContain('[redacted]');
  });

  it('redacts sensitive keys inside arrays of objects', () => {
    logger.info('arr', { attempts: [{ token: 'tok-in-array' }] });

    expect(lastLine()).not.toContain('tok-in-array');
  });

  // Over-redaction would be its own failure: an operator who cannot read the
  // log stops using it. Non-sensitive context must survive untouched.
  it('leaves non-sensitive meta byte-identical', () => {
    logger.info('ok', {
      organizationId: 'org-123',
      roomId: 'room-456',
      count: 42,
      ok: true,
      nested: { itemName: 'Gloves' },
    });

    const line = lastLine();
    expect(line).toContain('org-123');
    expect(line).toContain('room-456');
    expect(line).toContain('42');
    expect(line).toContain('Gloves');
    expect(line).not.toContain('[redacted]');
  });

  // WS4-T4-FIX: every `*_tokens` count matched the unanchored `token` pattern, so
  // production's clip-read and usage lines carried "[redacted]" for each count.
  it('writes the usage token counts of the clip-read and llm-usage lines as numbers', () => {
    logger.info('camera clip read', {
      camera_id: 'camera-1',
      prompt_tokens: 37704,
      completion_tokens: 10,
      thinking_tokens: 816,
      max_tokens: 8192,
    });
    expect(JSON.parse(lastLine())).toMatchObject({
      prompt_tokens: 37704,
      completion_tokens: 10,
      thinking_tokens: 816,
      max_tokens: 8192,
    });

    logger.info('llm usage', {
      input_tokens: 37704,
      output_tokens: 10,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      thinking_tokens: null,
    });
    expect(JSON.parse(lastLine())).toMatchObject({
      input_tokens: 37704,
      output_tokens: 10,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      thinking_tokens: null,
    });
  });

  it('still redacts a string or object logged under a token-count key', () => {
    logger.info('misuse', {
      thinking_tokens: 'sk-COUNT-KEY-SECRET',
      prompt_tokens: { bearer: 'NESTED-COUNT-SECRET' },
      token: 816,
    });

    const line = lastLine();
    expect(line).not.toContain('COUNT-KEY-SECRET');
    expect(line).not.toContain('NESTED-COUNT-SECRET');
    expect(JSON.parse(line)).toMatchObject({
      thinking_tokens: '[redacted]',
      prompt_tokens: '[redacted]',
      token: '[redacted]',
    });
  });

  it('still emits the standard envelope fields', () => {
    logger.info('shape', { a: 1 });

    const parsed = JSON.parse(lastLine()) as Record<string, unknown>;
    expect(parsed.level).toBe('info');
    expect(parsed.message).toBe('shape');
    expect(parsed).toHaveProperty('timestamp');
    expect(parsed).toHaveProperty('env');
  });

  it('does not mutate the caller’s meta object', () => {
    const meta = { authorization: 'Bearer keep-me' };
    logger.info('no mutation', meta);

    expect(meta.authorization).toBe('Bearer keep-me');
  });
});

// ── Regressions found by the PR review (all verified failing before the fix) ──
describe('logger/scrub — fail-closed guarantees', () => {
  it('redacts past the depth cap instead of emitting the raw subtree', () => {
    logger.info('deep', { a: { b: { c: { d: { e: { authorization: 'DEEP-SECRET' } } } } } });

    const line = lastLine();
    expect(line).not.toContain('DEEP-SECRET');
    expect(line).toContain('[truncated');
  });

  it('scrubs null-prototype objects — the shape Node request headers use', () => {
    const headers = Object.create(null) as Record<string, unknown>;
    headers.authorization = 'Bearer NULLPROTO-SECRET';
    headers.cookie = 'sid=NULLPROTO-SID';
    logger.info('np', { headers });

    const line = lastLine();
    expect(line).not.toContain('NULLPROTO-SECRET');
    expect(line).not.toContain('NULLPROTO-SID');
    expect(line).toContain('[redacted]');
  });

  it('does not emit class instances it refuses to inspect', () => {
    class Session {
      access_token = 'CLASS-INSTANCE-SECRET';
    }
    logger.info('cls', { session: new Session() });

    const line = lastLine();
    expect(line).not.toContain('CLASS-INSTANCE-SECRET');
    expect(line).toContain('[unscrubbed');
  });

  it('redacts camelCase secret keys, not just header-style ones', () => {
    logger.info('camel', {
      apiKey: 'CAMEL-1',
      sessionToken: 'CAMEL-2',
      webhookSecret: 'CAMEL-3',
      serviceRoleKey: 'CAMEL-4',
      email: 'leak@example.com',
    });

    const line = lastLine();
    for (const secret of ['CAMEL-1', 'CAMEL-2', 'CAMEL-3', 'CAMEL-4', 'leak@example.com']) {
      expect(line).not.toContain(secret);
    }
  });

  it('preserves a nested Error rather than flattening it to {}', () => {
    // info, not error: lastLine() reads console.log, and logger.error writes to
    // console.error. The nesting is what matters here, not the level.
    logger.info('nested err', { ctx: { err: new Error('boom-detail-kept') } });

    const line = lastLine();
    expect(line).toContain('boom-detail-kept');
  });

  it('never throws on circular meta — the depth cap breaks the cycle', () => {
    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;

    expect(() => logger.info('circular', { circular })).not.toThrow();

    const parsed = JSON.parse(lastLine()) as Record<string, unknown>;
    expect(parsed.level).toBe('info');
    expect(parsed.message).toBe('circular');
    // The scrubber truncates at MAX_SCRUB_DEPTH, so the cycle never reaches
    // JSON.stringify and the degraded fallback correctly does NOT fire.
    expect(parsed.meta_error).toBeUndefined();
  });

  it('degrades to level + message when meta cannot be serialized at all', () => {
    // BigInt is a primitive, so scrubValue passes it through untouched — and
    // JSON.stringify throws on it. This is the path the stringify guard exists
    // for; without the guard the logger throws and destroys the caller's error.
    expect(() => logger.info('bigint', { size: BigInt(9007199254740993n) })).not.toThrow();

    const parsed = JSON.parse(lastLine()) as Record<string, unknown>;
    expect(parsed.level).toBe('info');
    expect(parsed.message).toBe('bigint');
    expect(parsed.meta_error).toContain('could not be serialized');
  });
});
