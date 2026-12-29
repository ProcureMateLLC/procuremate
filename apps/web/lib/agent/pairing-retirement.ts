/** Leave a full day beyond a pairing window before retiring an abandoned attempt. */
export const ABANDONED_PAIRING_GRACE_MS = 24 * 60 * 60 * 1000;

export function abandonedPairingCutoff(now: Date): string {
  return new Date(now.getTime() - ABANDONED_PAIRING_GRACE_MS).toISOString();
}

export const RETIRED_PAIRING_UPDATE = {
  status: 'expired',
  token_hash: null,
  pairing_code: null,
  pairing_expires_at: null,
} as const;
