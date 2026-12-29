import { describe, it, expect } from 'vitest';
import { assertSameOrigin } from '../csrf';

function req(headers: Record<string, string>): Request {
  return new Request('http://app.test/api/auth/login', { method: 'POST', headers });
}

describe('assertSameOrigin', () => {
  it('allows a same-origin request (Origin host == forwarded host)', () => {
    const res = assertSameOrigin(
      req({ origin: 'https://app.test', 'x-forwarded-host': 'app.test' }),
    );
    expect(res).toBeNull();
  });

  it('rejects a cross-origin POST (login-CSRF) with 403', () => {
    const res = assertSameOrigin(
      req({ origin: 'https://evil.com', 'x-forwarded-host': 'app.test' }),
    );
    expect(res?.status).toBe(403);
  });

  it('rejects an opaque Origin: null (sandboxed iframe)', () => {
    const res = assertSameOrigin(req({ origin: 'null', 'x-forwarded-host': 'app.test' }));
    expect(res?.status).toBe(403);
  });

  it('falls back to Referer when Origin is absent and rejects a cross-host referer', () => {
    const res = assertSameOrigin(
      req({ referer: 'https://evil.com/x', 'x-forwarded-host': 'app.test' }),
    );
    expect(res?.status).toBe(403);
  });

  it('allows a same-host Referer when Origin is absent', () => {
    const res = assertSameOrigin(
      req({ referer: 'https://app.test/login', 'x-forwarded-host': 'app.test' }),
    );
    expect(res).toBeNull();
  });

  it('allows when neither Origin nor Referer is present (non-browser client)', () => {
    const res = assertSameOrigin(req({ 'x-forwarded-host': 'app.test' }));
    expect(res).toBeNull();
  });
});
