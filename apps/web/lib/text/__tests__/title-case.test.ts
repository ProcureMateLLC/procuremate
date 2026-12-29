import { describe, expect, it } from 'vitest';
import { toTitleCase } from '@/lib/text/title-case';

describe('toTitleCase', () => {
  it('capitalizes a single word', () => {
    expect(toTitleCase('attic')).toBe('Attic');
  });

  it('capitalizes every word', () => {
    expect(toTitleCase('break room')).toBe('Break Room');
    expect(toTitleCase('KITCHEN')).toBe('Kitchen');
    expect(toTitleCase('main STORAGE closet')).toBe('Main Storage Closet');
  });

  it('leaves digits and numbers intact', () => {
    expect(toTitleCase('room 1')).toBe('Room 1');
  });

  it('capitalizes across hyphens, slashes, and parentheses', () => {
    expect(toTitleCase('break-room cam')).toBe('Break-Room Cam');
    expect(toTitleCase('stress ball (purple)')).toBe('Stress Ball (Purple)');
  });

  it('trims and collapses internal whitespace', () => {
    expect(toTitleCase('  break   room  ')).toBe('Break Room');
  });

  it('returns empty string unchanged', () => {
    expect(toTitleCase('   ')).toBe('');
  });
});
