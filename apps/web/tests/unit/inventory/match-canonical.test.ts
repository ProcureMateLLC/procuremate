import { describe, expect, it } from 'vitest';
import {
  matchCanonical,
  matchCanonicals,
  type CanonicalItem,
} from '@/lib/inventory/match-canonical';

const make = (
  overrides: Partial<CanonicalItem> & { id: string; canonical_name: string },
): CanonicalItem => ({
  alt_names: null,
  category: null,
  unit_of_measure: null,
  ...overrides,
});

describe('matchCanonical', () => {
  const gloves = make({
    id: 'cu-001',
    canonical_name: 'Nitrile Gloves',
    alt_names: ['nitrile glove', 'examination gloves'],
    category: 'ppe',
    unit_of_measure: 'box',
  });
  const toothbrush = make({
    id: 'cu-002',
    canonical_name: 'Toothbrush',
    alt_names: ['toothbrushes', 'tb'],
  });
  const bareItem = make({
    id: 'cu-003',
    canonical_name: 'Hand Sanitizer',
    alt_names: null,
  });

  const canonicals: CanonicalItem[] = [gloves, toothbrush, bareItem];

  it('returns null when canonicals is empty', () => {
    expect(matchCanonical('Nitrile Gloves', [])).toBeNull();
  });

  it('matches exact canonical_name', () => {
    expect(matchCanonical('Nitrile Gloves', canonicals)).toBe(gloves);
  });

  it('matches canonical_name case-insensitively', () => {
    expect(matchCanonical('NITRILE GLOVES', canonicals)).toBe(gloves);
    expect(matchCanonical('nitrile gloves', canonicals)).toBe(gloves);
    expect(matchCanonical('Nitrile gloves', canonicals)).toBe(gloves);
  });

  it('matches against alt_names', () => {
    expect(matchCanonical('nitrile glove', canonicals)).toBe(gloves);
    expect(matchCanonical('Examination Gloves', canonicals)).toBe(gloves);
  });

  it('matches alt_names case-insensitively', () => {
    expect(matchCanonical('EXAMINATION GLOVES', canonicals)).toBe(gloves);
  });

  it('returns null when no match', () => {
    expect(matchCanonical('Random Item', canonicals)).toBeNull();
  });

  it('does not crash when alt_names is null', () => {
    expect(matchCanonical('Hand Sanitizer', canonicals)).toBe(bareItem);
    expect(matchCanonical('not in alt names', [bareItem])).toBeNull();
  });

  it('does not crash when alt_names is empty array', () => {
    const empty = make({ id: 'cu-004', canonical_name: 'Tape', alt_names: [] });
    expect(matchCanonical('Tape', [empty])).toBe(empty);
    expect(matchCanonical('Sticky Tape', [empty])).toBeNull();
  });

  it('returns the first match when multiple canonicals could match', () => {
    const dupA = make({ id: 'cu-A', canonical_name: 'Bandage' });
    const dupB = make({ id: 'cu-B', canonical_name: 'Bandage' });
    expect(matchCanonical('Bandage', [dupA, dupB])).toBe(dupA);
  });

  it('does not perform fuzzy / partial matching', () => {
    // Documented behavior: matching is strict equality (case-insensitive).
    // Fuzzy matching is a roadmap item.
    expect(matchCanonical('Nitrile Glov', canonicals)).toBeNull();
    expect(matchCanonical('Gloves', canonicals)).toBeNull();
  });

  it('trims leading/trailing whitespace on input', () => {
    // Updated behavior (get-mate-working): matchCanonicals — which
    // matchCanonical now delegates to — trims internally before lowercasing.
    // Chat input from Mate naturally has stray whitespace; being permissive
    // here is the documented contract going forward.
    expect(matchCanonical(' Nitrile Gloves ', canonicals)).toBe(gloves);
  });

  describe('plural/singular normalization', () => {
    const razor = make({
      id: 'cu-r',
      canonical_name: 'Disposable Razor',
      alt_names: ['razor', 'razors'],
    });
    const battery = make({ id: 'cu-bat', canonical_name: 'Battery', alt_names: null });
    const box = make({ id: 'cu-box', canonical_name: 'Box', alt_names: null });

    it('matches a multi-word plural against a singular canonical_name', () => {
      // The original Bug 1 repro: "disposable razors" matched nothing because
      // it equals neither "disposable razor" nor any alt_name.
      expect(matchCanonical('disposable razors', [razor])).toBe(razor);
    });

    it('matches a singular input against a plural-only catalog name', () => {
      const socks = make({ id: 'cu-s', canonical_name: 'Socks', alt_names: null });
      expect(matchCanonical('sock', [socks])).toBe(socks);
    });

    it('normalizes -es and -ies plural forms', () => {
      expect(matchCanonical('boxes', [box])).toBe(box);
      expect(matchCanonical('batteries', [battery])).toBe(battery);
      expect(
        matchCanonical('toothbrushes', [make({ id: 'x', canonical_name: 'Toothbrush' })]),
      ).not.toBeNull();
    });

    it('does NOT strip a real trailing "ss" (floss stays floss)', () => {
      const floss = make({ id: 'cu-f', canonical_name: 'Floss', alt_names: null });
      expect(matchCanonical('floss', [floss])).toBe(floss);
      // and a different short word is not mangled into a false match
      expect(matchCanonical('gas', [floss])).toBeNull();
    });

    it('preserves the ambiguity contract: a plural that normalizes to two canonicals returns both', () => {
      const sock = make({ id: 'cu-sock', canonical_name: 'Sock' });
      const socks = make({ id: 'cu-socks', canonical_name: 'Socks' });
      // Both normalize to "sock" — matchCanonicals must surface both so callers
      // reject on ambiguity rather than silently picking one.
      expect(matchCanonicals('socks', [sock, socks])).toHaveLength(2);
    });

    it('still does not fuzzy/partial match after normalization', () => {
      expect(matchCanonical('Gloves', canonicals)).toBeNull(); // not "Nitrile Gloves"
      expect(matchCanonical('Nitrile Glov', canonicals)).toBeNull();
    });
  });

  describe('PM-195: slight name variants resolve to the existing canonical', () => {
    it('matches a store-brand-suffixed variant onto the un-branded canonical', () => {
      const cookies = make({ id: 'cu-c', canonical_name: 'Animal Cookies' });
      // Re-importing under "(member's Mark)" must hit the existing SKU, not split it.
      expect(matchCanonical("Animal Cookies (member's Mark)", [cookies])).toBe(cookies);
    });

    it('matches a dash-suffixed variant onto a parenthetical-suffixed canonical', () => {
      const paste = make({ id: 'cu-tp', canonical_name: 'Toothpaste (Whitening)' });
      expect(matchCanonical('Toothpaste - Whitening', [paste])).toBe(paste);
    });

    it('still keeps genuinely different color variants apart', () => {
      const purple = make({ id: 'cu-p', canonical_name: 'Stress Ball (purple)' });
      expect(matchCanonical('Stress Ball (pink)', [purple])).toBeNull();
    });
  });
});
