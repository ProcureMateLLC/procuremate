import { expect, it } from 'vitest';
import {
  ABANDONED_PAIRING_GRACE_MS,
  abandonedPairingCutoff,
  RETIRED_PAIRING_UPDATE,
} from '../pairing-retirement';

it('keeps a full 24-hour grace beyond the pairing window, across a day boundary', () => {
  const now = new Date('2026-10-19T00:00:00.123Z');
  expect(ABANDONED_PAIRING_GRACE_MS).toBe(86_400_000);
  expect(abandonedPairingCutoff(now)).toBe('2026-10-18T00:00:00.123Z');
  expect(now.toISOString()).toBe('2026-10-19T00:00:00.123Z');
});

it('uses the same terminal payload as pair/start without deleting the agent', () => {
  expect(RETIRED_PAIRING_UPDATE).toEqual({
    status: 'expired',
    token_hash: null,
    pairing_code: null,
    pairing_expires_at: null,
  });
});
