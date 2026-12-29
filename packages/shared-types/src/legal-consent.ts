// Bump only when a Terms or Privacy change deliberately requires reacceptance.
// This is a user's account preference/attestation, not an immutable legal ledger.
export const LEGAL_CONSENT_VERSION = '2026-09-27';

export function legalConsentMetadata(version: string, acceptedAt: string) {
  return { legal_consent: { version, accepted_at: acceptedAt } };
}

export function hasCurrentLegalConsent(
  metadata: unknown,
  version = LEGAL_CONSENT_VERSION,
): boolean {
  return readLegalConsent(metadata)?.version === version;
}

export function readLegalConsent(
  metadata: unknown,
): { version: string; accepted_at: string } | null {
  if (!metadata || typeof metadata !== 'object' || !('legal_consent' in metadata)) return null;
  const consent = metadata.legal_consent;
  if (
    consent !== null &&
    typeof consent === 'object' &&
    'version' in consent &&
    typeof consent.version === 'string' &&
    consent.version.length > 0 &&
    'accepted_at' in consent &&
    typeof consent.accepted_at === 'string' &&
    Number.isFinite(Date.parse(consent.accepted_at))
  )
    return { version: consent.version, accepted_at: consent.accepted_at };
  return null;
}
