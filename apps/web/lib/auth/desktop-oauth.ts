/** Only the desktop that holds the matching nonce and PKCE verifier can finish sign-in. */
export function desktopOAuthReturnUrl(params: URLSearchParams): string | null {
  const state = params.get('desktop_state');
  if (!state || !/^[a-f0-9]{64}$/.test(state)) return null;
  const code = params.get('code');
  const error = params.get('error') ?? params.get('error_description');
  if (!error && (!code || code.length > 2048)) return null;
  const target = new URL('procuremate://auth/callback');
  target.searchParams.set('state', state);
  if (error) target.searchParams.set('error', 'sign_in_incomplete');
  else target.searchParams.set('code', code!);
  return target.href;
}
