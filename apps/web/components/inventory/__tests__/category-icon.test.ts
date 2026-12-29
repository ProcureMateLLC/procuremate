import { describe, it, expect } from 'vitest';
import { normalizeCategoryInput, categoryLabel } from '../category-icon';

describe('normalizeCategoryInput', () => {
  it('maps a canonical category (by id or label, any case) to its stored id', () => {
    expect(normalizeCategoryInput('Food')).toBe('food');
    expect(normalizeCategoryInput('food')).toBe('food');
    expect(normalizeCategoryInput('HYGIENE')).toBe('hygiene');
  });

  it('keeps a custom category as trimmed free text (no longer forced to "other")', () => {
    expect(normalizeCategoryInput('Drinks')).toBe('Drinks');
    expect(normalizeCategoryInput('  Paper Goods  ')).toBe('Paper Goods');
  });

  it('treats empty / whitespace-only input as no category', () => {
    expect(normalizeCategoryInput('')).toBeNull();
    expect(normalizeCategoryInput('   ')).toBeNull();
  });

  it('round-trips with categoryLabel for display', () => {
    expect(categoryLabel(normalizeCategoryInput('Food'))).toBe('Food');
    expect(categoryLabel(normalizeCategoryInput('Drinks'))).toBe('Drinks');
  });
});
