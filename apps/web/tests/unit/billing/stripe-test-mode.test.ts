import { describe, it, expect } from 'vitest';
import { stripeE2eGate, type StripeE2eEnv } from '@/tests/e2e/helpers/stripe-test-mode';

const ALLOWED: StripeE2eEnv = {
  stripeSecretKey: 'sk_test_abc123',
  optIn: '1',
  vercelEnv: 'preview',
  nodeEnv: 'test',
};

describe('stripeE2eGate', () => {
  it('allows a fully-configured test-mode run', () => {
    expect(stripeE2eGate(ALLOWED)).toEqual({ allowed: true });
  });

  // The layer that actually protects customers. Everything else stops us
  // reaching this one by accident.
  it('REFUSES a live secret key', () => {
    const gate = stripeE2eGate({ ...ALLOWED, stripeSecretKey: 'sk_live_realmoney' });
    expect(gate.allowed).toBe(false);
    expect(gate.allowed === false && gate.reason).toContain('live Stripe');
  });

  it('refuses in production even when everything else is set', () => {
    const gate = stripeE2eGate({ ...ALLOWED, vercelEnv: 'production' });
    expect(gate.allowed).toBe(false);
    expect(gate.allowed === false && gate.reason).toContain('production');
  });

  // A production deployment holding a test key by mistake must still be refused,
  // so the production check cannot be reached only via the key check.
  it('refuses in production even with a test key', () => {
    expect(
      stripeE2eGate({ ...ALLOWED, vercelEnv: 'production', stripeSecretKey: 'sk_test_x' }).allowed,
    ).toBe(false);
  });

  it('falls back to NODE_ENV when VERCEL_ENV is absent', () => {
    expect(stripeE2eGate({ ...ALLOWED, vercelEnv: undefined, nodeEnv: 'production' }).allowed).toBe(
      false,
    );
    expect(stripeE2eGate({ ...ALLOWED, vercelEnv: undefined, nodeEnv: 'test' }).allowed).toBe(true);
  });

  // Having a test key exported in a shell must not silently start creating
  // billing objects on an ordinary `npm run test:e2e`.
  it('requires an explicit opt-in', () => {
    expect(stripeE2eGate({ ...ALLOWED, optIn: undefined }).allowed).toBe(false);
    expect(stripeE2eGate({ ...ALLOWED, optIn: '0' }).allowed).toBe(false);
    expect(stripeE2eGate({ ...ALLOWED, optIn: 'true' }).allowed).toBe(false);
  });

  it('skips (does not fail) when Stripe simply is not configured', () => {
    const gate = stripeE2eGate({ ...ALLOWED, stripeSecretKey: undefined });
    expect(gate.allowed).toBe(false);
    expect(gate.allowed === false && gate.reason).toContain('not set');
  });
});
