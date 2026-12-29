/**
 * Home's greeting, kept pure so the server's first guess and the browser's
 * correction use the same rule.
 *
 * The phase must come from the reader's clock. Home renders on the server,
 * which runs in UTC, so reading the hour there greeted an Eastern-time morning
 * with "Good afternoon".
 */
export type GreetingPhase = 'Good morning' | 'Good afternoon' | 'Good evening';

export function greetingPhase(hour: number): GreetingPhase {
  if (hour < 5) return 'Good evening';
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}

/** The hour (0–23) at `now` in an IANA time zone, or null when the zone is missing or unknown. */
export function hourInTimeZone(now: Date, timeZone: string | null | undefined): number | null {
  if (!timeZone) return null;
  try {
    const hour = Number.parseInt(
      new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone }).format(now),
      10,
    );
    return Number.isInteger(hour) ? hour % 24 : null;
  } catch {
    // An unknown zone name throws a RangeError; the browser corrects the phase.
    return null;
  }
}

/** "Good morning, Sam" — or "Hello, Sam" while the reader's clock is not known yet. */
export function greetingText(phase: GreetingPhase | null, firstName: string): string {
  const name = firstName.trim() || 'there';
  return `${phase ?? 'Hello'}, ${name}`;
}
