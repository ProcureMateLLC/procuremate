import { describe, it, expect } from 'vitest';
import {
  photoBudget,
  ONBOARDING_PHOTOS_PER_ROOM_NO_CARD,
  ONBOARDING_PHOTOS_TOTAL_NO_CARD,
  ONBOARDING_PHOTOS_PER_ROOM_WITH_CARD,
} from '../photo-budget';

describe('photoBudget', () => {
  it('caps a card-less org per room and overall', () => {
    expect(photoBudget({ hasPaymentMethod: false, photosUsed: 0 })).toEqual({
      perRoom: ONBOARDING_PHOTOS_PER_ROOM_NO_CARD,
      remaining: ONBOARDING_PHOTOS_TOTAL_NO_CARD,
      exhausted: false,
    });
  });

  it('shrinks the per-room allowance to what is left overall', () => {
    const used = ONBOARDING_PHOTOS_TOTAL_NO_CARD - 2;
    expect(photoBudget({ hasPaymentMethod: false, photosUsed: used })).toEqual({
      perRoom: 2,
      remaining: 2,
      exhausted: false,
    });
  });

  it('reports exhaustion at the overall cap', () => {
    const budget = photoBudget({
      hasPaymentMethod: false,
      photosUsed: ONBOARDING_PHOTOS_TOTAL_NO_CARD,
    });
    expect(budget).toEqual({ perRoom: 0, remaining: 0, exhausted: true });
  });

  it('never reports a negative allowance if usage overshoots', () => {
    const budget = photoBudget({
      hasPaymentMethod: false,
      photosUsed: ONBOARDING_PHOTOS_TOTAL_NO_CARD + 5,
    });
    expect(budget.perRoom).toBe(0);
    expect(budget.remaining).toBe(0);
    expect(budget.exhausted).toBe(true);
  });

  it('leaves an org with a card on the standard per-batch limit and no overall cap', () => {
    expect(photoBudget({ hasPaymentMethod: true, photosUsed: 400 })).toEqual({
      perRoom: ONBOARDING_PHOTOS_PER_ROOM_WITH_CARD,
      remaining: null,
      exhausted: false,
    });
  });
});
