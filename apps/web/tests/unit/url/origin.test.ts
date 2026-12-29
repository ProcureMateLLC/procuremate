import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getRequestOrigin, getCanonicalOrigin } from '@/lib/url/origin';

function makeReq(headers: Record<string, string>) {
  return { headers: new Headers(headers) } as unknown as Request;
}

describe('getRequestOrigin', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    // CI sets NEXT_PUBLIC_APP_URL (to localhost); clear it so the "no canonical
    // domain set" cases are hermetic and don't inherit it. Tests that need a
    // canonical domain stub it themselves.
    vi.stubEnv('NEXT_PUBLIC_APP_URL', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('prefers x-forwarded-proto + x-forwarded-host', () => {
    const req = makeReq({
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'app.procuremate.ai',
    });
    expect(getRequestOrigin(req)).toBe('https://app.procuremate.ai');
  });

  it('falls back to host header with https default', () => {
    const req = makeReq({ host: 'app.procuremate.ai' });
    expect(getRequestOrigin(req)).toBe('https://app.procuremate.ai');
  });

  it('keeps http for localhost', () => {
    const req = makeReq({ host: 'localhost:3000' });
    expect(getRequestOrigin(req)).toBe('http://localhost:3000');
  });

  it('falls back to NEXT_PUBLIC_APP_URL when no headers', () => {
    const req = makeReq({});
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://procuremate.ai');
    expect(getRequestOrigin(req)).toBe('https://procuremate.ai');
  });

  it('never uses a *.vercel.app deployment host — falls back to the canonical domain', () => {
    // Deployment URLs sit behind Vercel Deployment Protection; a Stripe/auth
    // redirect that lands there shows visitors a Vercel login wall. The canonical
    // custom domain must win (PM-checkout-wall).
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.procuremateai.com');
    const req = makeReq({
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'frontend-c4mmy5v7t-main-pm-app.vercel.app',
    });
    expect(getRequestOrigin(req)).toBe('https://www.procuremateai.com');
  });

  it('ignores a vercel.app plain host header too', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.procuremateai.com');
    const req = makeReq({ host: 'frontend-main-pm-app.vercel.app' });
    expect(getRequestOrigin(req)).toBe('https://www.procuremateai.com');
  });

  it('keeps the vercel.app host as a last resort when no canonical domain is set (previews)', () => {
    // Preview deployments have no custom domain and no NEXT_PUBLIC_APP_URL; there a
    // vercel.app origin is the only correct answer — better than localhost.
    const req = makeReq({ host: 'frontend-preview-abc.vercel.app' });
    expect(getRequestOrigin(req)).toBe('https://frontend-preview-abc.vercel.app');
  });
});

describe('getCanonicalOrigin', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('NEXT_PUBLIC_APP_URL', undefined);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('prefers NEXT_PUBLIC_APP_URL over a spoofable Host / X-Forwarded-Host', () => {
    // Payment redirect targets must never trust the request host.
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.procuremateai.com');
    const req = makeReq({ host: 'evil.example.com', 'x-forwarded-host': 'evil.example.com' });
    expect(getCanonicalOrigin(req)).toBe('https://www.procuremateai.com');
  });

  it('falls back to the request origin on previews (no canonical set)', () => {
    const req = makeReq({ host: 'frontend-preview-abc.vercel.app' });
    expect(getCanonicalOrigin(req)).toBe('https://frontend-preview-abc.vercel.app');
  });
});
