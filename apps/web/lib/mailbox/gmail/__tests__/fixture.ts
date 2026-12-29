import type { SessionContext } from '@/lib/auth/session';
import { GMAIL_SCOPE, type GmailConfig, type GmailConsent } from '../contracts';
export const session: SessionContext = {
  userId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  role: 'owner',
  email: 'operator@example.test',
  organizationName: 'Fixture',
  vertical: 'other',
};
export const config: GmailConfig = {
  clientId: 'fixture-client',
  clientSecret: 'fixture-secret',
  appOrigin: 'https://app.example.test',
  redirectUri: 'https://app.example.test/api/mailbox/gmail/callback',
  isolatedMailboxProject: true,
};
export const consent: GmailConsent = {
  version: 'gmail-consent-v1',
  folders: 'inbox',
  historyDays: 30,
  purpose: 'invoice_and_order_evidence',
  retention: 'transient_body_retained_business_evidence',
  acknowledged: true,
};
export const now = 1793000000000;
export const connectionId = '33333333-3333-4333-8333-333333333333';
export const token = () => ({
  access_token: 'fixture-access',
  refresh_token: 'fixture-refresh',
  token_type: 'Bearer',
  expires_in: 3600,
  scope: GMAIL_SCOPE,
});
export const profile = () => ({
  emailAddress: 'Accounts@Example.test',
  historyId: '9007199254740993',
});
export const response = (value: unknown) => new Response(JSON.stringify(value));
