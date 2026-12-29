import { describe, expect, it } from 'vitest';
import { desktopOAuthReturnUrl } from '../desktop-oauth';

describe('desktop OAuth callback relay', () => {
  it('returns only the single-use code and state to a fixed app destination', () => {
    const state = 'a'.repeat(64);
    const result = desktopOAuthReturnUrl(
      new URLSearchParams({
        desktop_state: state,
        code: 'code&with=reserved',
        next: 'https://attacker.example',
        access_token: 'must-not-forward',
      }),
    );
    const url = new URL(result!);
    expect(url.protocol).toBe('procuremate:');
    expect(url.host).toBe('auth');
    expect(url.pathname).toBe('/callback');
    expect([...url.searchParams]).toEqual([
      ['state', state],
      ['code', 'code&with=reserved'],
    ]);
  });
  it('returns a generic cancellation without reflecting provider text', () => {
    const url = desktopOAuthReturnUrl(
      new URLSearchParams({ desktop_state: 'b'.repeat(64), error_description: 'untrusted text' }),
    );
    expect(new URL(url!).searchParams.get('error')).toBe('sign_in_incomplete');
  });
  it.each([
    {},
    { desktop_state: 'bad', code: 'code' },
    { desktop_state: 'a'.repeat(64) },
    { desktop_state: 'a'.repeat(64), code: 'x'.repeat(2049) },
  ])('rejects an incomplete or invalid response', (params) => {
    const query = new URLSearchParams();
    if (params.desktop_state) query.set('desktop_state', params.desktop_state);
    if (params.code) query.set('code', params.code);
    expect(desktopOAuthReturnUrl(query)).toBeNull();
  });
});
