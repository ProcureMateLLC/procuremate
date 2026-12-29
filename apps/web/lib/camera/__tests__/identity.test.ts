import { describe, expect, it } from 'vitest';
import { normalizeCameraMac } from '../identity';

describe('normalizeCameraMac', () => {
  it('canonicalizes colon, dash, and bare formats to uppercase colon form', () => {
    expect(normalizeCameraMac('aa:bb:cc:dd:ee:fe')).toBe('AA:BB:CC:DD:EE:FE');
    expect(normalizeCameraMac('aa-bb-cc-dd-ee-fe')).toBe('AA:BB:CC:DD:EE:FE');
    expect(normalizeCameraMac(' aabbccddeefe ')).toBe('AA:BB:CC:DD:EE:FE');
  });

  it('rejects sentinel and multicast addresses that cannot identify a device', () => {
    expect(normalizeCameraMac('00:00:00:00:00:00')).toBeNull();
    expect(normalizeCameraMac('ff:ff:ff:ff:ff:ff')).toBeNull();
    // First octet's low bit set = multicast, never a device's own address.
    expect(normalizeCameraMac('01:00:5e:00:00:01')).toBeNull();
  });

  it('rejects malformed values', () => {
    expect(normalizeCameraMac(null)).toBeNull();
    expect(normalizeCameraMac(undefined)).toBeNull();
    expect(normalizeCameraMac('')).toBeNull();
    expect(normalizeCameraMac('aa:bb-cc:dd:ee:fe')).toBeNull();
    expect(normalizeCameraMac('not-a-mac')).toBeNull();
  });
});
