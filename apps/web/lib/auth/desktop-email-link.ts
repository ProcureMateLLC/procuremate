/** Accept only our existing confirmation email contract, never an arbitrary navigation. */
export function resolveDesktopEmailLink(
  value: string,
  appOrigin: string,
  purpose: 'recovery' | 'signup',
): string | null {
  try {
    const url = new URL(value.trim());
    const app = new URL(appOrigin);
    const productionOrigins = ['https://procuremateai.com', 'https://www.procuremateai.com'];
    const trusted =
      url.origin === app.origin ||
      (productionOrigins.includes(url.origin) && productionOrigins.includes(app.origin));
    const token = url.searchParams.get('token_hash');
    if (
      !trusted ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.pathname !== '/auth/confirm' ||
      url.searchParams.get('type') !== purpose ||
      !token ||
      token.length > 512
    )
      return null;
    const destination = new URL('/auth/confirm', app);
    destination.searchParams.set('token_hash', token);
    destination.searchParams.set('type', purpose);
    destination.searchParams.set('next', purpose === 'recovery' ? '/auth/reset' : '/onboarding');
    return destination.href;
  } catch {
    return null;
  }
}
