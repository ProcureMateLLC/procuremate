import { describe, it, expect } from 'vitest';
import { canAdminister } from '../permissions';

describe('canAdminister', () => {
  it('grants managers the same admin access as owners', () => {
    expect(canAdminister('owner')).toBe(true);
    expect(canAdminister('manager')).toBe(true);
  });

  it('denies staff', () => {
    expect(canAdminister('staff')).toBe(false);
  });
});
