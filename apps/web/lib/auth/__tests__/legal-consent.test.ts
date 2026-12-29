import { describe, expect, it } from 'vitest';
import {
  hasCurrentLegalConsent,
  legalConsentMetadata,
  LEGAL_CONSENT_VERSION,
} from '@procuremate/shared-types';
import { legalConsentNext, legalConsentPath } from '../legal-consent';

describe('account legal consent', () => {
  it('requires an actual saved acceptance, including a valid timestamp', () => {
    for (const metadata of [
      undefined,
      null,
      {},
      { legal_consent: true },
      { legal_consent: { version: LEGAL_CONSENT_VERSION } },
      { legal_consent: { version: LEGAL_CONSENT_VERSION, accepted_at: 'invalid' } },
    ]) {
      expect(hasCurrentLegalConsent(metadata)).toBe(false);
    }
  });

  it('keeps acceptance across sessions for the same version and asks again for a changed version', () => {
    const metadata = legalConsentMetadata(LEGAL_CONSENT_VERSION, '2026-09-27T12:00:00.000Z');
    expect(hasCurrentLegalConsent(metadata)).toBe(true);
    expect(hasCurrentLegalConsent(metadata, 'future-policy')).toBe(false);
    expect(hasCurrentLegalConsent({})).toBe(false);
  });

  it('keeps local deep links and prevents off-site redirects or consent loops', () => {
    expect(legalConsentPath('/inventory?room=one')).toBe(
      '/auth/consent?next=%2Finventory%3Froom%3Done',
    );
    expect(legalConsentNext('/auth/consent?next=/auth/consent')).toBe('/dashboard');
    expect(legalConsentNext('//evil.example')).toBe('/dashboard');
  });
});
