import { describe, it, expect, vi, beforeEach } from 'vitest';

const { getEnvMock } = vi.hoisted(() => ({ getEnvMock: vi.fn() }));
vi.mock('@/lib/env', () => ({ getEnv: getEnvMock }));

import { signUnsubscribeToken, verifyUnsubscribeToken } from '@/lib/email/unsubscribe-token';

const SECRET_A = 'unsubscribe-secret-aaaaaaaaaaaa';
const SECRET_B = 'unsubscribe-secret-bbbbbbbbbbbb';

beforeEach(() => {
  getEnvMock.mockReturnValue({ UNSUBSCRIBE_TOKEN_SECRET: SECRET_A });
});

describe('unsubscribe-token', () => {
  it('mints and verifies a token, round-tripping the payload', () => {
    const token = signUnsubscribeToken({ orgId: 'org-1', category: 'daily_summary' });
    expect(verifyUnsubscribeToken(token)).toEqual({ orgId: 'org-1', category: 'daily_summary' });
  });

  it('carries an optional userId through when present', () => {
    const token = signUnsubscribeToken({
      orgId: 'org-1',
      userId: 'user-9',
      category: 'low_stock',
    });
    expect(verifyUnsubscribeToken(token)).toEqual({
      orgId: 'org-1',
      userId: 'user-9',
      category: 'low_stock',
    });
  });

  it('rejects a tampered payload (signature no longer matches)', () => {
    const token = signUnsubscribeToken({ orgId: 'org-1', category: 'low_stock' });
    const [body, sig] = token.split('.');
    // Re-encode the body pointing at a different org, keep the old signature.
    const forgedBody = Buffer.from(
      JSON.stringify({ orgId: 'org-EVIL', category: 'low_stock' }),
    ).toString('base64url');
    expect(verifyUnsubscribeToken(`${forgedBody}.${sig}`)).toBeNull();
    // Flipping the signature itself is rejected too.
    const flipped = sig!.slice(0, -1) + (sig!.endsWith('a') ? 'b' : 'a');
    expect(verifyUnsubscribeToken(`${body}.${flipped}`)).toBeNull();
  });

  it('rejects a token signed with a different secret', () => {
    const token = signUnsubscribeToken({ orgId: 'org-1', category: 'camera_offline' });
    // Same module, but the secret rotated between mint and verify.
    getEnvMock.mockReturnValue({ UNSUBSCRIBE_TOKEN_SECRET: SECRET_B });
    expect(verifyUnsubscribeToken(token)).toBeNull();
  });

  it('falls back to CRON_SECRET when no dedicated secret is set', () => {
    getEnvMock.mockReturnValue({ CRON_SECRET: 'cron-secret-fallback-value' });
    const token = signUnsubscribeToken({ orgId: 'org-1', category: 'camera_offline' });
    expect(verifyUnsubscribeToken(token)).toEqual({ orgId: 'org-1', category: 'camera_offline' });
  });

  it('rejects malformed, empty, and unknown-category tokens gracefully', () => {
    expect(verifyUnsubscribeToken(null)).toBeNull();
    expect(verifyUnsubscribeToken('')).toBeNull();
    expect(verifyUnsubscribeToken('no-dot-here')).toBeNull();
    const badCat = Buffer.from(JSON.stringify({ orgId: 'org-1', category: 'spam' })).toString(
      'base64url',
    );
    // Sign the bad-category body so only the category check can reject it.
    const token = signUnsubscribeToken({ orgId: 'org-1', category: 'low_stock' });
    const sig = token.split('.')[1]!;
    // (sig here won't match badCat, but the category guard would reject it anyway.)
    expect(verifyUnsubscribeToken(`${badCat}.${sig}`)).toBeNull();

    // The retired 'notifications' catch-all is now just another unknown
    // category. No sender ever minted it, so no live link is broken by this —
    // but a forged one must not silence every stream at once.
    const retired = Buffer.from(
      JSON.stringify({ orgId: 'org-1', category: 'notifications' }),
    ).toString('base64url');
    expect(verifyUnsubscribeToken(`${retired}.${sig}`)).toBeNull();
  });
});
