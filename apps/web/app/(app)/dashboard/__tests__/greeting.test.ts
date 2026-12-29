import { describe, expect, it } from 'vitest';
import { greetingPhase, greetingText, hourInTimeZone } from '../greeting';

describe('greetingPhase', () => {
  it.each([
    [0, 'Good evening'],
    [4, 'Good evening'],
    [5, 'Good morning'],
    [11, 'Good morning'],
    [12, 'Good afternoon'],
    [16, 'Good afternoon'],
    [17, 'Good evening'],
    [23, 'Good evening'],
  ])('hour %i reads as %s', (hour, phase) => {
    expect(greetingPhase(hour)).toBe(phase);
  });
});

describe('hourInTimeZone', () => {
  // 13:48 UTC is 9:48 in New York in late October (EDT, UTC−4). This is the
  // case production got wrong: the server's UTC hour said "Good afternoon".
  const now = new Date('2026-10-28T13:48:00Z');

  it('reads the hour in the given zone, not the server one', () => {
    expect(hourInTimeZone(now, 'America/New_York')).toBe(9);
    expect(hourInTimeZone(now, 'UTC')).toBe(13);
    expect(greetingPhase(hourInTimeZone(now, 'America/New_York') ?? -1)).toBe('Good morning');
  });

  it('returns midnight as 0, not 24', () => {
    expect(hourInTimeZone(new Date('2026-10-28T04:30:00Z'), 'America/New_York')).toBe(0);
  });

  it.each([null, undefined, '', 'Not/AZone'])('returns null for %s', (zone) => {
    expect(hourInTimeZone(now, zone)).toBeNull();
  });
});

describe('greetingText', () => {
  it('greets by first name with the phase', () => {
    expect(greetingText('Good morning', 'Riley')).toBe('Good morning, Riley');
  });

  it('says hello while the phase is unknown', () => {
    expect(greetingText(null, 'Riley')).toBe('Hello, Riley');
  });

  it('falls back to "there" without a name', () => {
    expect(greetingText('Good evening', '  ')).toBe('Good evening, there');
  });
});
