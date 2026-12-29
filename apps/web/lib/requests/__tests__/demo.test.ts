import { describe, expect, it } from 'vitest';
import { buildDemoRequests } from '../demo';

/**
 * The demo fixture only exists to let someone SEE the flow populated (via ?demo=1)
 * without seeding real rows. These tests keep it from
 * rotting into an incoherent mock: it must exercise the real engine and cover the
 * cases the screen is meant to show — a covered ask, a short ask that offers Buy
 * instead, more than one building waiting, and a working compose picker.
 */
describe('buildDemoRequests', () => {
  const demo = buildDemoRequests();

  it('produces more than one building waiting, oldest first', () => {
    expect(demo.groups.length).toBeGreaterThan(1);
    for (let i = 1; i < demo.groups.length; i++) {
      const prev = demo.groups[i - 1]!.oldestRequestedAt;
      const curr = demo.groups[i]!.oldestRequestedAt;
      expect(prev.localeCompare(curr)).toBeLessThanOrEqual(0);
    }
  });

  it('counts real people waiting in each group', () => {
    for (const group of demo.groups) {
      expect(group.waiting).toBe(group.lines.length);
      expect(group.waiting).toBeGreaterThan(0);
    }
  });

  it('shows at least one ask the hub can cover and one it cannot', () => {
    const lines = demo.groups.flatMap((g) => g.lines);
    expect(lines.some((l) => l.approvable)).toBe(true);
    expect(lines.some((l) => !l.approvable && l.shortfall > 0)).toBe(true);
  });

  it('never offers more than the hub actually has', () => {
    for (const line of demo.groups.flatMap((g) => g.lines)) {
      if (line.approvable) expect(line.hubAvailable).toBeGreaterThanOrEqual(line.requestedQuantity);
    }
  });

  it('gives the compose picker real sources with a valid default', () => {
    expect(demo.sources.length).toBeGreaterThan(1);
    expect(demo.sources.some((s) => s.id === demo.defaultSourceId)).toBe(true);
  });

  it('only offers usuals it can pre-fill with a quantity', () => {
    expect(demo.usuals.length).toBeGreaterThan(0);
    for (const usual of demo.usuals) {
      expect(usual.suggested).not.toBeNull();
      expect(usual.suggested!.quantity).toBeGreaterThan(0);
    }
  });
});
