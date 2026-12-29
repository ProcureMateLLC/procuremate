import { z } from 'zod';

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const GMAIL_CALLBACK_PATH = '/api/mailbox/gmail/callback';
export const gmailConsentSchema = z
  .object({
    version: z.literal('gmail-consent-v1'),
    folders: z.enum(['inbox', 'all_mail']),
    historyDays: z.union([z.literal(0), z.literal(30), z.literal(90)]),
    purpose: z.literal('invoice_and_order_evidence'),
    retention: z.literal('transient_body_retained_business_evidence'),
    acknowledged: z.literal(true),
  })
  .strict();
export type GmailConsent = z.infer<typeof gmailConsentSchema>;

/** Shared disclosure for the native connection form and retained consent. */
export const gmailConsentDisclosure = {
  grant:
    'Google grants read access to your entire Gmail mailbox, including attachments. Your folder and history choices only limit what ProcureMate imports.',
  purpose:
    'Import invoices and order evidence for this workspace. Messages cannot authorize purchases, inventory changes, or changes to your settings.',
  retention:
    'Message bodies are processed transiently. Imported attachments and business evidence stay with your records until separately deleted; disconnecting does not erase verified purchases.',
  disconnect:
    'Disconnect stops new imports and revokes this mailbox integration’s Google grant. It does not send, change, or delete your emails.',
} as const;

export type GmailErrorCode =
  | 'forbidden'
  | 'invalid_consent'
  | 'invalid_state'
  | 'denied'
  | 'needs_reauth'
  | 'scope_mismatch'
  | 'unavailable'
  | 'invalid_response'
  | 'not_configured';
export class GmailError extends Error {
  constructor(readonly code: GmailErrorCode) {
    super(code);
  }
}
export interface GmailConfig {
  clientId: string;
  clientSecret: string;
  appOrigin: string;
  redirectUri: string;
  /** Separate Google project from login and other integrations: revocation is project-wide. */
  isolatedMailboxProject: true;
}
export interface GmailTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  refreshExpiresAt: number | null;
  scope: typeof GMAIL_SCOPE;
}
export interface GmailBinding {
  organizationId: string;
  connectionId: string;
  mailbox: string;
}
export interface GmailConnectionView extends GmailBinding {
  status: 'connected';
  consent: GmailConsent;
}

export const gmailConnectionsSchema = z.array(
  z.strictObject({
    connectionId: z.uuid(),
    organizationId: z.uuid(),
    mailbox: z.email(),
    status: z.enum([
      'pending',
      'active',
      'paused',
      'needs_reauth',
      'revocation_pending',
      'disconnected',
    ]),
    consent: gmailConsentSchema,
  }),
);
export type GmailConnections = z.infer<typeof gmailConnectionsSchema>;

export const gmailSyncProgressSchema = z.strictObject({
  connectionId: z.uuid(),
  phase: z.enum(['not_started', 'backfill', 'history', 'idle']),
  coverageGaps: z.array(z.enum(['history_expired', 'window_limited'])),
  captureGaps: z.array(z.string().regex(/^[a-z_]{1,100}$/)).max(20),
  lastSuccessAt: z.string().nullable(),
  nextPollAt: z.string().nullable(),
  attempts: z.number().int().min(0).max(5),
  error: z
    .enum([
      'provider_unavailable',
      'invalid_source',
      'needs_reauth',
      'retry_exhausted',
      'revocation_failed',
    ])
    .nullable(),
  pending: z.number().int().nonnegative(),
  review: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});
