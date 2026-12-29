import { describe, expect, it } from 'vitest';
import { canExchangeSetupAssertion } from '../bridge-actor';

describe('canExchangeSetupAssertion', () => {
  it.each(['owner', 'manager'])('allows the current workspace admin %s', (role) => {
    expect(canExchangeSetupAssertion(role)).toBe(true);
  });

  it.each(['staff', null, undefined, '', 'admin', 'OWNER', 1, {}, ['owner']])(
    'rejects a non-admin or unknown role: %j',
    (role) => {
      expect(canExchangeSetupAssertion(role)).toBe(false);
    },
  );
});
