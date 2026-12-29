import { randomBytes } from 'node:crypto';
import { isTrustedNavigation, isTrustedOAuthStart } from './security';

/** The browser receives only a PKCE challenge; its verifier stays in the app's session. */
export class DesktopOAuthSignIn {
  private pending: { state: string; next: string; expiresAt: number } | null = null;

  constructor(
    private readonly appOrigin: string,
    private readonly authOrigin: string,
    private readonly nonce = () => randomBytes(32).toString('hex'),
    private readonly now = () => Date.now(),
  ) {}

  start(target: string): string {
    const url = new URL(target);
    const callback = new URL(url.searchParams.get('redirect_to') ?? '');
    if (
      !isTrustedOAuthStart(target, this.authOrigin) ||
      url.username ||
      url.password ||
      !['google', 'apple'].includes(url.searchParams.get('provider') ?? '') ||
      url.searchParams.get('code_challenge_method') !== 's256' ||
      !/^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get('code_challenge') ?? '') ||
      !isTrustedNavigation(callback.href, this.appOrigin) ||
      callback.pathname !== '/auth/callback'
    )
      throw new Error('Could not start social sign-in. Please try again.');

    const destination = new URL(callback.searchParams.get('next') ?? '/dashboard', this.appOrigin);
    const next = isTrustedNavigation(destination.href, this.appOrigin)
      ? `${destination.pathname}${destination.search}${destination.hash}`
      : '/dashboard';
    const state = this.nonce();
    this.pending = { state, next, expiresAt: this.now() + 10 * 60 * 1000 };
    callback.searchParams.set('desktop_state', state);
    url.searchParams.set('redirect_to', callback.href);
    return url.href;
  }

  cancel(): void {
    this.pending = null;
  }

  complete(target: string): string | null {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return null;
    }
    const pending = this.pending;
    if (
      !pending ||
      this.now() >= pending.expiresAt ||
      url.protocol !== 'procuremate:' ||
      url.host !== 'auth' ||
      url.pathname !== '/callback' ||
      url.username ||
      url.password ||
      url.hash ||
      url.searchParams.get('state') !== pending.state
    )
      return null;
    const code = url.searchParams.get('code');
    const error = url.searchParams.get('error');
    if (!error && (!code || code.length > 2048)) return null;
    this.pending = null;
    if (error) {
      const login = new URL('/login', this.appOrigin);
      login.searchParams.set('redirect', pending.next);
      login.searchParams.set('error', 'Social sign-in was not completed. Please try again.');
      return login.href;
    }
    const callback = new URL('/auth/callback', this.appOrigin);
    callback.searchParams.set('code', code!);
    callback.searchParams.set('next', pending.next);
    return callback.href;
  }
}
