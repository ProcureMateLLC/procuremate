import { describe, expect, it } from 'vitest';

import { boardSeverity } from '../severity';

describe('boardSeverity (verdict-aware room severity)', () => {
  it('is crit ONLY for a genuine facility shortage (verdict restock)', () => {
    expect(boardSeverity('running_low', 'restock')).toBe('crit');
  });
  it('downgrades a coverable shortfall to move, never crit', () => {
    // Below par here, but a sibling room covers it → a transfer, not a buy.
    expect(boardSeverity('running_low', 'move')).toBe('move');
  });
  it('treats a below-par item with an ok verdict as low, not crit', () => {
    // e.g. exactly at par: status running_low but the engine says it is fine.
    expect(boardSeverity('running_low', 'ok')).toBe('low');
    expect(boardSeverity('getting_low', 'ok')).toBe('low');
  });
  it('is ok for healthy stock regardless of verdict', () => {
    expect(boardSeverity('plenty', 'ok')).toBe('ok');
    expect(boardSeverity('overstocked', undefined)).toBe('ok');
  });
  it('without a verdict, never invents a crit (only low/ok)', () => {
    expect(boardSeverity('running_low', undefined)).toBe('low');
    expect(boardSeverity('plenty', undefined)).toBe('ok');
  });
  it('keeps an unmeasured item neutral: never red, never earned-green (PM-432)', () => {
    expect(boardSeverity('no_target', 'ok')).toBe('no_target');
    expect(boardSeverity('no_target', undefined)).toBe('no_target');
  });
});
