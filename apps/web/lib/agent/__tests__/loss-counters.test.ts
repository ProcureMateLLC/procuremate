import { describe, expect, it } from 'vitest';
import { readLossCounters, readParkedResults } from '../loss-counters';

describe('readLossCounters', () => {
  it('treats an omitted field as absent, so older Helpers log nothing', () => {
    expect(readLossCounters(undefined)).toEqual({ kind: 'absent' });
  });

  it('keeps only causes with losses since the last report', () => {
    expect(
      readLossCounters({
        held_to_lens: { since_report: 1, total: 4 },
        empty_reply: { since_report: 0, total: 2 },
        results_rejected_4xx: { since_report: 0, total: 0 },
      }),
    ).toEqual({
      kind: 'counted',
      newSinceReport: { held_to_lens: { since_report: 1, total: 4 } },
    });
  });

  it('accepts an empty set of causes', () => {
    expect(readLossCounters({})).toEqual({ kind: 'counted', newSinceReport: {} });
  });

  it('tolerates extra per-cause fields but reports only the two counts', () => {
    expect(
      readLossCounters({ read_failed: { since_report: 2, total: 3, last_at: 'later' } }),
    ).toEqual({
      kind: 'counted',
      newSinceReport: { read_failed: { since_report: 2, total: 3 } },
    });
  });

  it('accepts the longest allowed cause name and the most causes', () => {
    const counters = Object.fromEntries(
      Array.from({ length: 32 }, (_, index) => [
        `${'c'.repeat(38)}${String(index).padStart(2, '0')}`,
        { since_report: 0, total: index },
      ]),
    );
    expect(readLossCounters(counters)).toEqual({ kind: 'counted', newSinceReport: {} });
  });

  it.each([
    ['null', null],
    ['a number', 3],
    ['a string', 'held_to_lens'],
    ['a list', [{ since_report: 1, total: 1 }]],
    ['a negative count', { held_to_lens: { since_report: -1, total: 1 } }],
    ['a fractional count', { held_to_lens: { since_report: 0.5, total: 1 } }],
    ['a count given as text', { held_to_lens: { since_report: '1', total: 1 } }],
    ['a missing total', { held_to_lens: { since_report: 1 } }],
    ['a bare number per cause', { held_to_lens: 1 }],
    ['an upper-case cause', { Held_To_Lens: { since_report: 1, total: 1 } }],
    ['a cause with spaces', { 'held to lens': { since_report: 1, total: 1 } }],
    ['an empty cause', { '': { since_report: 1, total: 1 } }],
    ['a 41-character cause', { ['c'.repeat(41)]: { since_report: 1, total: 1 } }],
    [
      '33 causes',
      Object.fromEntries(
        Array.from({ length: 33 }, (_, index) => [`cause_${index}`, { since_report: 0, total: 0 }]),
      ),
    ],
  ])('reports %s as malformed', (_name, value) => {
    expect(readLossCounters(value)).toEqual({ kind: 'malformed' });
  });
});

describe('readParkedResults', () => {
  it('treats an omitted field as absent, so older Helpers log nothing', () => {
    expect(readParkedResults(undefined)).toEqual({ kind: 'absent' });
  });

  it('keeps only the codes something is parked under', () => {
    expect(readParkedResults({ plan_required: 3, http_422: 0 })).toEqual({
      kind: 'counted',
      parked: { plan_required: 3 },
    });
  });

  it.each([
    ['null', null],
    ['a list', [1]],
    ['a negative count', { plan_required: -1 }],
    ['a fractional count', { plan_required: 0.5 }],
    ['a count given as text', { plan_required: '1' }],
    ['an upper-case code', { Plan_Required: 1 }],
    [
      '33 codes',
      Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`code_${index}`, 1])),
    ],
  ])('reports %s as malformed', (_name, value) => {
    expect(readParkedResults(value)).toEqual({ kind: 'malformed' });
  });
});
