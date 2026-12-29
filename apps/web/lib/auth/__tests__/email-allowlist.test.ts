import { describe, expect, it } from 'vitest';
import { matchesEmailAllowlist } from '@/lib/auth/email-allowlist';

describe('matchesEmailAllowlist', () => {
  it('matches nobody when the list is unset or blank', () => {
    expect(matchesEmailAllowlist('riley@example.com', undefined)).toBe(false);
    expect(matchesEmailAllowlist('riley@example.com', null)).toBe(false);
    expect(matchesEmailAllowlist('riley@example.com', '')).toBe(false);
    expect(matchesEmailAllowlist('riley@example.com', '  ,  ')).toBe(false);
  });

  it('matches a listed address and refuses everyone else', () => {
    const list = 'riley@example.com,casey@example.com,jordan@example.com';
    expect(matchesEmailAllowlist('riley@example.com', list)).toBe(true);
    expect(matchesEmailAllowlist('casey@example.com', list)).toBe(true);
    expect(matchesEmailAllowlist('jordan@example.com', list)).toBe(true);
    expect(matchesEmailAllowlist('someone@else.com', list)).toBe(false);
  });

  it('folds case and tolerates spacing on both sides', () => {
    const list = ' Riley@Example.com , second@example.com ';
    expect(matchesEmailAllowlist('riley@example.com', list)).toBe(true);
    expect(matchesEmailAllowlist(' SECOND@EXAMPLE.COM ', list)).toBe(true);
  });

  it('never matches a missing or blank address', () => {
    const list = 'riley@example.com,,';
    expect(matchesEmailAllowlist(null, list)).toBe(false);
    expect(matchesEmailAllowlist(undefined, list)).toBe(false);
    expect(matchesEmailAllowlist('', list)).toBe(false);
    expect(matchesEmailAllowlist('   ', list)).toBe(false);
  });

  // The reason matching is `===` and not `includes`/`endsWith`. Anyone can
  // register `notriley@…` or a lookalike domain, so a "more forgiving" match
  // would hand the preview to strangers. These pin that shut.
  it('refuses an address that merely contains or extends a listed one', () => {
    const list = 'riley@example.com';
    expect(matchesEmailAllowlist('notriley@example.com', list)).toBe(false);
    expect(matchesEmailAllowlist('riley@example.com.attacker.test', list)).toBe(false);
    expect(matchesEmailAllowlist('riley@example.co', list)).toBe(false);
    expect(matchesEmailAllowlist('riley@example.com riley@example.com', list)).toBe(false);
    // …and the listed address must not match a longer entry either.
    expect(matchesEmailAllowlist('riley@example.com', 'notriley@example.com')).toBe(false);
  });
});
