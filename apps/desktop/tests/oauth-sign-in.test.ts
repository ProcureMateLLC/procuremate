import { describe, expect, it } from 'vitest';
import { DesktopOAuthSignIn } from '../src/oauth-sign-in';

const appOrigin = 'https://www.procuremateai.com';
const authOrigin = 'https://auth.example.com';
const state = 'a'.repeat(64);
const start = (provider = 'google') => {
  const url = new URL('/auth/v1/authorize', authOrigin);
  url.searchParams.set('provider', provider);
  url.searchParams.set('code_challenge', 'x'.repeat(43));
  url.searchParams.set('code_challenge_method', 's256');
  url.searchParams.set('redirect_to', `${appOrigin}/auth/callback?next=/inventory`);
  return url.href;
};
const reply = (nonce = state) => `procuremate://auth/callback?state=${nonce}&code=one-use-code`;

describe('desktop social sign-in', () => {
  it.each(['google', 'apple'])(
    'returns %s to the initiating desktop session once with PKCE intact',
    (provider) => {
      const flow = new DesktopOAuthSignIn(appOrigin, authOrigin, () => state);
      const browser = new URL(flow.start(start(provider)));
      expect(browser.searchParams.get('provider')).toBe(provider);
      expect(browser.searchParams.get('code_challenge')).toBe('x'.repeat(43));
      const callback = new URL(browser.searchParams.get('redirect_to')!);
      expect(callback.pathname).toBe('/auth/callback');
      expect(callback.searchParams.get('desktop_state')).toBe(state);
      expect(flow.complete(reply())).toBe(
        `${appOrigin}/auth/callback?code=one-use-code&next=%2Finventory`,
      );
      expect(flow.complete(reply())).toBeNull();
    },
  );

  it('rejects unsolicited, mismatched, expired and malformed callbacks', () => {
    let now = 0;
    const flow = new DesktopOAuthSignIn(
      appOrigin,
      authOrigin,
      () => state,
      () => now,
    );
    expect(flow.complete(reply())).toBeNull();
    flow.start(start());
    expect(flow.complete(reply('b'.repeat(64)))).toBeNull();
    expect(flow.complete(reply().replace('://auth/', '://other/'))).toBeNull();
    expect(flow.complete(`procuremate://auth/callback?state=${state}`)).toBeNull();
    now = 10 * 60 * 1000;
    expect(flow.complete(reply())).toBeNull();
  });

  it('accepts only the latest attempt and cancels an attempt whose browser could not open', () => {
    let nonce = state;
    const flow = new DesktopOAuthSignIn(appOrigin, authOrigin, () => nonce);
    flow.start(start());
    nonce = 'b'.repeat(64);
    flow.start(start());
    expect(flow.complete(reply())).toBeNull();
    expect(flow.complete(reply(nonce))).not.toBeNull();
    flow.start(start());
    flow.cancel();
    expect(flow.complete(reply(nonce))).toBeNull();
  });

  it.each([
    (url: URL) => {
      url.hostname = 'attacker.example';
    },
    (url: URL) => {
      url.username = 'spoof';
    },
    (url: URL) => {
      url.searchParams.set('provider', 'other');
    },
    (url: URL) => {
      url.searchParams.delete('code_challenge');
    },
    (url: URL) => {
      url.searchParams.set('code_challenge_method', 'plain');
    },
    (url: URL) => {
      url.searchParams.set('redirect_to', 'https://attacker.example/auth/callback');
    },
    (url: URL) => {
      url.searchParams.set('redirect_to', `${appOrigin}/other`);
    },
  ])('refuses unsafe or non-PKCE authorization starts', (mutate) => {
    const url = new URL(start());
    mutate(url);
    expect(() => new DesktopOAuthSignIn(appOrigin, authOrigin).start(url.href)).toThrow();
  });

  it('returns provider cancellation to desktop sign-in without exchanging a code', () => {
    const flow = new DesktopOAuthSignIn(appOrigin, authOrigin, () => state);
    flow.start(start());
    const result = flow.complete(`procuremate://auth/callback?state=${state}&error=access_denied`);
    expect(new URL(result!).pathname).toBe('/login');
    expect(new URL(result!).searchParams.get('error')).toContain('Social sign-in');
    expect(flow.complete(reply())).toBeNull();
  });
});
