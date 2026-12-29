import { describe, it, expect } from 'vitest';
import { clearPhotoCount, countReviewTag } from '../count-review';

const row = { name: 'Gloves', quantity: 3, unit: 'box' };

describe('countReviewTag', () => {
  it('says nothing for a count a person typed', () => {
    expect(countReviewTag(row)).toBeNull();
  });

  it('asks to check a count read off a photo', () => {
    expect(countReviewTag({ ...row, countSource: 'photo', countConfidence: 'high' })).toBe(
      'Count from photo — check it',
    );
    expect(countReviewTag({ ...row, countSource: 'photo' })).toBe('Count from photo — check it');
  });

  it('says so when the reader was unsure of the photo count', () => {
    expect(countReviewTag({ ...row, countSource: 'photo', countConfidence: 'low' })).toBe(
      'Count uncertain — check it',
    );
  });

  it('keeps "Needs review" for a missing count, unit or name', () => {
    expect(countReviewTag({ ...row, quantity: null })).toBe('Needs review');
    expect(countReviewTag({ ...row, quantity: 0 })).toBe('Needs review');
    expect(countReviewTag({ ...row, unit: ' ' })).toBe('Needs review');
    expect(countReviewTag({ ...row, name: 'Unknown item', countSource: 'photo' })).toBe(
      'Needs review',
    );
  });
});

describe('clearPhotoCount', () => {
  it('drops the photo marks once a person sets the count', () => {
    const cleared = clearPhotoCount({ ...row, countSource: 'photo', countConfidence: 'low' });
    expect(cleared).toEqual(row);
    expect('countSource' in cleared).toBe(false);
    expect('countConfidence' in cleared).toBe(false);
  });
});
