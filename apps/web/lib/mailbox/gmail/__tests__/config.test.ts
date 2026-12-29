import { beforeEach, describe, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ env: vi.fn(), keys: vi.fn() }));
vi.mock('@/lib/env', () => ({ getEnv: m.env }));
vi.mock('@/lib/sources/credentials', () => ({ requireSourceCredentialConfiguration: m.keys }));
import { gmailAvailable, gmailConfig } from '../config';
const settings = () => ({
  GMAIL_MAILBOX_ENABLED: 'true',
  GMAIL_MAILBOX_ISOLATED_PROJECT: 'true',
  GMAIL_MAILBOX_CLIENT_ID: 'fixture-client',
  GMAIL_MAILBOX_CLIENT_SECRET: 'fixture-secret',
  NEXT_PUBLIC_APP_URL: 'https://app.example.test',
});
beforeEach(() => {
  vi.resetAllMocks();
  m.env.mockReturnValue(settings());
});
describe('Gmail configuration', () => {
  it('requires explicit dedicated mailbox activation and key protection', () => {
    expect(gmailAvailable()).toBe(true);
    m.env.mockReturnValue({ ...settings(), GMAIL_MAILBOX_ENABLED: 'false' });
    expect(gmailAvailable()).toBe(false);
    m.env.mockReturnValue({ ...settings(), GMAIL_MAILBOX_ISOLATED_PROJECT: 'false' });
    expect(gmailAvailable()).toBe(false);
    m.env.mockReturnValue(settings());
    m.keys.mockImplementation(() => {
      throw new Error('private secret detail');
    });
    expect(() => gmailConfig()).toThrow('not_configured');
  });
  it('uses only configured exact origin and never a provider/login credential fallback', () => {
    expect(gmailConfig().redirectUri).toBe('https://app.example.test/api/mailbox/gmail/callback');
    m.env.mockReturnValue({
      ...settings(),
      NEXT_PUBLIC_APP_URL: 'https://app.example.test/unsafe',
    });
    expect(gmailAvailable()).toBe(false);
    m.env.mockReturnValue({
      ...settings(),
      GMAIL_MAILBOX_CLIENT_SECRET: undefined,
      SUPABASE_AUTH_GOOGLE_SECRET: 'unrelated-login',
    });
    expect(gmailAvailable()).toBe(false);
  });
});
