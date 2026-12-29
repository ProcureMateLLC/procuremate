import { describe, it, expect } from 'vitest';
import { canRunResearch } from '../research-access';

describe('canRunResearch', () => {
  it('allows owner and manager', () => {
    expect(canRunResearch('owner')).toBe(true);
    expect(canRunResearch('manager')).toBe(true);
  });

  it('denies staff', () => {
    expect(canRunResearch('staff')).toBe(false);
  });
});
