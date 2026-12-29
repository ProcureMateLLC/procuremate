import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { verifySquareSignature } from '../signature';
const registration = { notificationUrl: 'https://example.com/webhook', signatureKey: 'asdf1234' };
describe('Square raw notification authentication', () => {
  it('matches the published Square verification vector', () => {
    expect(
      verifySquareSignature(
        Buffer.from('{"hello":"world"}'),
        '2kRE5qRU2tR+tBGlDwMEw2avJ7QM4ikPYD/PJ3bd9Og=',
        registration,
      ),
    ).toBe(true);
  });
  it('rejects modified raw bytes, signature, registered URL/key and oversized input', () => {
    const body = Buffer.from('{"text":"café"}'),
      signature = createHmac('sha256', registration.signatureKey)
        .update(registration.notificationUrl)
        .update(body)
        .digest('base64');
    expect(verifySquareSignature(body, signature, registration)).toBe(true);
    expect(verifySquareSignature(Buffer.from('{ "text":"café"}'), signature, registration)).toBe(
      false,
    );
    expect(verifySquareSignature(body, 'A' + signature.slice(1), registration)).toBe(false);
    expect(
      verifySquareSignature(body, signature, {
        ...registration,
        notificationUrl: registration.notificationUrl + '/',
      }),
    ).toBe(false);
    expect(verifySquareSignature(body, signature, { ...registration, signatureKey: 'wrong' })).toBe(
      false,
    );
    expect(
      verifySquareSignature(body, signature, {
        ...registration,
        notificationUrl: 'http://example.com/webhook',
      }),
    ).toBe(false);
    expect(verifySquareSignature(Buffer.alloc(1048577), signature, registration)).toBe(false);
    for (const invalid of [null, '', 'a'.repeat(43), '../' + signature, signature + '\n'])
      expect(verifySquareSignature(body, invalid, registration)).toBe(false);
  });
});
