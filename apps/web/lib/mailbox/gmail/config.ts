import 'server-only';
import { getEnv } from '@/lib/env';
import { requireSourceCredentialConfiguration } from '@/lib/sources/credentials';
import { GMAIL_CALLBACK_PATH, GmailError, type GmailConfig } from './contracts';
import { validateGmailConfig } from './oauth';

export function gmailConfig(): GmailConfig {
  try {
    const env = getEnv();
    if (
      env.GMAIL_MAILBOX_ENABLED !== 'true' ||
      env.GMAIL_MAILBOX_ISOLATED_PROJECT !== 'true' ||
      !env.GMAIL_MAILBOX_CLIENT_ID ||
      !env.GMAIL_MAILBOX_CLIENT_SECRET
    )
      throw new GmailError('not_configured');
    requireSourceCredentialConfiguration();
    // Canonical configured origin only: never trust a callback Host/forwarded header.
    const config: GmailConfig = {
      clientId: env.GMAIL_MAILBOX_CLIENT_ID,
      clientSecret: env.GMAIL_MAILBOX_CLIENT_SECRET,
      appOrigin: env.NEXT_PUBLIC_APP_URL,
      redirectUri: new URL(GMAIL_CALLBACK_PATH, env.NEXT_PUBLIC_APP_URL).href,
      isolatedMailboxProject: true,
    };
    validateGmailConfig(config);
    return config;
  } catch {
    throw new GmailError('not_configured');
  }
}

export function gmailAvailable() {
  try {
    gmailConfig();
    return true;
  } catch {
    return false;
  }
}

export function gmailCaptureAvailable() {
  return getEnv().GMAIL_CAPTURE_ENABLED === 'true' && gmailAvailable();
}
