import { describe, expect, it } from 'vitest';
import { cameraEntitlement } from '../camera-entitlement';
const now = Date.parse('2026-10-18T12:00:00Z');
const trial = {
  plan: 'starter' as const,
  extraCameras: 0,
  billingStatus: 'trialing',
  trialEndsAt: '2026-11-17T12:00:00Z',
  hasPaymentMethod: false,
};
describe('one-camera trial entitlement', () => {
  it('gives a first-time Starter trial one actual camera allowance', () => {
    expect(cameraEntitlement(trial, now)).toEqual({ capacity: 1, trialEndsAt: trial.trialEndsAt });
  });
  it('does not turn selected Pro or extra cameras into a larger free trial', () => {
    expect(cameraEntitlement({ ...trial, plan: 'pro', extraCameras: 3 }, now)).toEqual({
      capacity: 1,
      trialEndsAt: trial.trialEndsAt,
    });
  });
  it('gives a Pro checkout with a card on file its whole allowance during the trial', () => {
    expect(
      cameraEntitlement({ ...trial, plan: 'pro', extraCameras: 3, hasPaymentMethod: true }, now),
    ).toEqual({ capacity: 4, trialEndsAt: null });
  });
  it.each(['past_due', 'paused', 'canceled'])(
    'keeps the Pro plan allowance outside the trial whatever the billing status (%s)',
    (billingStatus) => {
      expect(
        cameraEntitlement({ ...trial, plan: 'pro', extraCameras: 1, billingStatus }, now),
      ).toEqual({ capacity: 2, trialEndsAt: null });
    },
  );
  it.each([trial.trialEndsAt, '2026-10-17T00:00:00Z', 'invalid', ''])(
    'stops at expiry or invalid date: %s',
    (trialEndsAt) => {
      expect(
        cameraEntitlement({ ...trial, trialEndsAt }, Date.parse(trial.trialEndsAt)).capacity,
      ).toBe(0);
    },
  );
  it.each(['past_due', 'canceled', 'locked'])('does not grant access for %s', (billingStatus) => {
    expect(cameraEntitlement({ ...trial, billingStatus }, now).capacity).toBe(0);
  });
  it('preserves active Pro including purchased extras after trial expiration', () => {
    expect(
      cameraEntitlement(
        { ...trial, billingStatus: 'active', plan: 'pro', extraCameras: 2, trialEndsAt: 'invalid' },
        now,
      ),
    ).toEqual({ capacity: 3, trialEndsAt: null });
  });
  it('does not invent post-trial camera access on paid Starter', () => {
    expect(cameraEntitlement({ ...trial, billingStatus: 'active' }, now).capacity).toBe(0);
  });
});
