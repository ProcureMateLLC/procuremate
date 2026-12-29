import { roomAttentionPresentation } from '../presentation';

describe('roomAttentionPresentation', () => {
  it('keeps an empty room distinct from a healthy stocked room', () => {
    expect(
      roomAttentionPresentation({ inventoryCount: 0, criticalCount: 0, moveCount: 0, lowCount: 0 }),
    ).toEqual({ kind: 'neutral', label: 'No inventory yet' });
    expect(
      roomAttentionPresentation({ inventoryCount: 3, criticalCount: 0, moveCount: 0, lowCount: 0 }),
    ).toEqual({ kind: 'healthy', label: 'No items need attention' });
  });

  it('preserves the server rollup priority in one mutually exclusive cue', () => {
    expect(
      roomAttentionPresentation({ inventoryCount: 1, criticalCount: 0, moveCount: 1, lowCount: 0 }),
    ).toEqual({ kind: 'move', label: '1 move' });
    expect(
      roomAttentionPresentation({ inventoryCount: 4, criticalCount: 2, moveCount: 1, lowCount: 3 }),
    ).toEqual({ kind: 'critical', label: '2 critical · 1 move · 3 low' });
    expect(
      roomAttentionPresentation({ inventoryCount: 4, criticalCount: 0, moveCount: 0, lowCount: 2 }),
    ).toEqual({ kind: 'low', label: '2 low' });
  });
});
