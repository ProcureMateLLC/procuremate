import { describe, expect, it } from 'vitest';
import { relativeAge, relativeAgeAgo } from '../relative-age';

const NOW = new Date('2026-08-11T12:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('relativeAge', () => {
  it('reports the coarsest unit that is still true', () => {
    expect(relativeAge(ago(30 * 1000), NOW)).toBe('just now');
    expect(relativeAge(ago(5 * MINUTE), NOW)).toBe('5m');
    expect(relativeAge(ago(3 * HOUR), NOW)).toBe('3h');
    expect(relativeAge(ago(10 * DAY), NOW)).toBe('10d');
  });

  it('rolls over only once the larger unit is whole', () => {
    expect(relativeAge(ago(59 * MINUTE), NOW)).toBe('59m');
    expect(relativeAge(ago(HOUR), NOW)).toBe('1h');
    expect(relativeAge(ago(23 * HOUR), NOW)).toBe('23h');
    expect(relativeAge(ago(DAY), NOW)).toBe('1d');
  });

  it('does not render a clock skew as a negative age', () => {
    // A server timestamp a few seconds ahead of the browser is routine, and
    // "-1m ago" would read as a bug in the product rather than in the clock.
    expect(relativeAge(ago(-30 * 1000), NOW)).toBe('just now');
  });

  it('degrades to "just now" on an unparseable date rather than printing NaN', () => {
    // The camera row's own former helper produced the literal string "NaNd ago"
    // here, which shipped to the page as-is.
    expect(relativeAge('not a date', NOW)).toBe('just now');
    expect(relativeAge('', NOW)).toBe('just now');
  });
});

describe('relativeAgeAgo', () => {
  it('suffixes a real duration', () => {
    expect(relativeAgeAgo(ago(5 * MINUTE), NOW)).toBe('5m ago');
    expect(relativeAgeAgo(ago(10 * DAY), NOW)).toBe('10d ago');
  });

  it('leaves "just now" alone, which is the case every caller gets wrong', () => {
    expect(relativeAgeAgo(ago(30 * 1000), NOW)).toBe('just now');
    expect(relativeAgeAgo('not a date', NOW)).toBe('just now');
  });
});
