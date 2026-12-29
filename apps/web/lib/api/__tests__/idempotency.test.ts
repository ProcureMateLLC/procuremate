import { describe, it, expect } from 'vitest';
import { idempotencyKey, getIdempotent, putIdempotent } from '../idempotency';

/**
 * Without UPSTASH_REDIS_* (the unit-test + local-dev case) every helper no-ops,
 * which is exactly what keeps the no-key / no-Redis capture path byte-identical.
 */
function reqWith(headers: Record<string, string>): Request {
  return new Request('https://x/api/inventory/photo-scan', { method: 'POST', headers });
}

describe('idempotencyKey', () => {
  it('returns null when the header is absent', () => {
    expect(idempotencyKey(reqWith({}))).toBeNull();
  });
  it('returns the trimmed key when present', () => {
    expect(idempotencyKey(reqWith({ 'x-client-request-id': '  abc-123 ' }))).toBe('abc-123');
  });
  it('rejects an over-long key', () => {
    expect(idempotencyKey(reqWith({ 'x-client-request-id': 'x'.repeat(201) }))).toBeNull();
  });
});

describe('cache helpers without Redis configured', () => {
  it('getIdempotent resolves null (no-op)', async () => {
    expect(await getIdempotent('org-1', 'k')).toBeNull();
  });
  it('putIdempotent resolves without throwing (no-op)', async () => {
    await expect(putIdempotent('org-1', 'k', { items: [] })).resolves.toBeUndefined();
  });
});
