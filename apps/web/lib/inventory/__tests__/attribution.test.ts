import { describe, it, expect } from 'vitest';
import { sortByOutflow } from '../attribution';

describe('sortByOutflow', () => {
  it('orders the biggest remover first without mutating the input', () => {
    const input = [
      { actorName: 'A', outUnits: 2 },
      { actorName: 'B', outUnits: 9 },
      { actorName: 'C', outUnits: 5 },
    ];
    expect(sortByOutflow(input).map((p) => p.actorName)).toEqual(['B', 'C', 'A']);
    expect(input[0]!.actorName).toBe('A');
  });
});
