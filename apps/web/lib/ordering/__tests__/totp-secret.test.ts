import { describe, expect, it } from 'vitest';
import { looksLikeOneTimeCode } from '../totp-secret';

describe('looksLikeOneTimeCode', () => {
  it.each(['123456', '654 321', '12345678', ' 1234567 '])('flags %j as a one-time code', (v) => {
    expect(looksLikeOneTimeCode(v)).toBe(true);
  });

  it.each(['', 'JBSWY3DPEHPK3PXP', 'jbsw y3dp ehpk 3pxp', '12345', '123456789', '12345A'])(
    'accepts %j as something other than a one-time code',
    (v) => {
      expect(looksLikeOneTimeCode(v)).toBe(false);
    },
  );
});
