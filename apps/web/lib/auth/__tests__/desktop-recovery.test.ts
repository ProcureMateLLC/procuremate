import { describe, expect, it } from 'vitest';
import { resolveDesktopEmailLink } from '../desktop-email-link';

describe('desktop recovery links', () => {
  const origin = 'https://www.procuremateai.com';
  it('confirms a new account inside the app without accepting a recovery token as signup', () => {
    expect(
      resolveDesktopEmailLink(
        `${origin}/auth/confirm?token_hash=abc&type=signup`,
        origin,
        'signup',
      ),
    ).toBe(`${origin}/auth/confirm?token_hash=abc&type=signup&next=%2Fonboarding`);
    expect(
      resolveDesktopEmailLink(
        `${origin}/auth/confirm?token_hash=abc&type=recovery`,
        origin,
        'signup',
      ),
    ).toBeNull();
  });
  it('keeps a recovery token on the desktop origin and forces the password form', () => {
    expect(
      resolveDesktopEmailLink(
        'https://procuremateai.com/auth/confirm?token_hash=abc&type=recovery&next=https://evil.test',
        origin,
        'recovery',
      ),
    ).toBe(`${origin}/auth/confirm?token_hash=abc&type=recovery&next=%2Fauth%2Freset`);
  });
  it.each([
    'https://evil.test/auth/confirm?token_hash=abc&type=recovery',
    'https://www.procuremateai.com.evil.test/auth/confirm?token_hash=abc&type=recovery',
    'https://user@www.procuremateai.com/auth/confirm?token_hash=abc&type=recovery',
    'http://www.procuremateai.com/auth/confirm?token_hash=abc&type=recovery',
    'https://www.procuremateai.com/auth/confirm?token_hash=abc&type=signup',
    'https://www.procuremateai.com/auth/confirm?type=recovery',
    'https://www.procuremateai.com/inventory?token_hash=abc&type=recovery',
    'javascript:alert(1)',
  ])('rejects unrelated or invalid links: %s', (link) => {
    expect(resolveDesktopEmailLink(link, origin, 'recovery')).toBeNull();
  });
});
