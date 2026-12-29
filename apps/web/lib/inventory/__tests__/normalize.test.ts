import { describe, it, expect } from 'vitest';
import { normalizeItemName } from '../normalize';

describe('normalizeItemName', () => {
  it('lowercases, trims, and collapses internal whitespace', () => {
    expect(normalizeItemName('  Bed   Frames ')).toBe('bed frame');
  });
  it('singularizes a trailing plural head noun', () => {
    expect(normalizeItemName('disposable razors')).toBe('disposable razor');
    expect(normalizeItemName('batteries')).toBe('battery');
    expect(normalizeItemName('boxes')).toBe('box');
    expect(normalizeItemName('brushes')).toBe('brush');
  });
  it('leaves short words and non-plural -s/-ss/-us/-is words alone', () => {
    expect(normalizeItemName('gas')).toBe('gas');
    expect(normalizeItemName('floss')).toBe('floss');
    expect(normalizeItemName('status')).toBe('status');
    expect(normalizeItemName('basis')).toBe('basis');
  });
  it('leaves a short (<=3) word ending in -s alone (the length guard)', () => {
    expect(normalizeItemName('bus')).toBe('bus');
  });
  it('returns empty string for whitespace-only input', () => {
    expect(normalizeItemName('   ')).toBe('');
  });

  // --- PM-195: duplicate SKUs from inconsistent canonicalization ---
  describe('punctuation normalization', () => {
    it('reduces a dash suffix and a parenthetical suffix to the same form', () => {
      // Tom's of Maine toothpaste logged once with a dash suffix and once with a
      // parenthetical suffix must collapse to one SKU.
      expect(normalizeItemName('Toothpaste - Whitening')).toBe(
        normalizeItemName('Toothpaste (Whitening)'),
      );
      expect(normalizeItemName("Tom's of Maine Toothpaste - Fluoride Free")).toBe(
        normalizeItemName("Tom's of Maine Toothpaste (Fluoride Free)"),
      );
    });

    it('treats a hyphen and a space the same', () => {
      expect(normalizeItemName('Coca-Cola')).toBe(normalizeItemName('Coca Cola'));
    });

    it('ignores apostrophes', () => {
      expect(normalizeItemName("Tom's")).toBe(normalizeItemName('Toms'));
    });

    it('does NOT merge genuinely different variants (color stays distinct)', () => {
      // Conservative: only punctuation is normalized, not the descriptor words.
      expect(normalizeItemName('Stress Ball (purple)')).not.toBe(
        normalizeItemName('Stress Ball (pink)'),
      );
    });
  });

  describe('store-brand qualifier stripping', () => {
    it('strips a parenthetical store brand so it matches the un-branded name', () => {
      expect(normalizeItemName("Animal Cookies (member's Mark)")).toBe(
        normalizeItemName('Animal Cookies'),
      );
    });

    it('strips a multi-word store brand (longest phrase first)', () => {
      expect(normalizeItemName('Paper Towels (Kirkland Signature)')).toBe(
        normalizeItemName('Paper Towels'),
      );
      expect(normalizeItemName('Trash Bags (Kirkland)')).toBe(normalizeItemName('Trash Bags'));
    });

    it('strips a store brand written as a dash suffix', () => {
      expect(normalizeItemName('Animal Cookies - Great Value')).toBe(
        normalizeItemName('Animal Cookies'),
      );
    });

    it('does NOT strip a brand-like word that is part of the product name', () => {
      // No delimiter -> not treated as a qualifier, so it is left intact and
      // stays its own (un-merged) item — the conservative choice.
      expect(normalizeItemName('Equate Allergy Relief')).not.toBe(
        normalizeItemName('Allergy Relief'),
      );
    });
  });

  describe('cases deliberately left for fuzzy matching (PM-174)', () => {
    it('does NOT merge a missing-space typo (Sunny D vs Sunnyd)', () => {
      // Removing internal spaces is a fuzzy/typo concern, not a deterministic
      // normalization; merging here risks over-merging distinct products.
      expect(normalizeItemName('Sunny D')).not.toBe(normalizeItemName('Sunnyd'));
    });
  });
});
