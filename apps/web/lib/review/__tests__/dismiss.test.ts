import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ReviewDecide from '../decide';
import { decideReview, ReviewDecisionError as DecisionError } from '../decide';
import { dismissReview, ReviewDecisionError, type DismissInput } from '../dismiss';

vi.mock('../decide', async (importOriginal) => ({
  ...(await importOriginal<typeof ReviewDecide>()),
  decideReview: vi.fn(),
}));

const decide = vi.mocked(decideReview);
const sb = {} as Parameters<typeof decideReview>[0];
const input: DismissInput = {
  organizationId: 'org-1',
  userId: 'user-1',
  source: 'inference_result',
  id: '11111111-1111-4111-8111-111111111111',
};

beforeEach(() => {
  decide.mockReset();
});

describe('the dismiss-only review seam', () => {
  it('forwards the caller and identity with rejection and returns the shared result', async () => {
    const receipt = { status: 'rejected' as const };
    const result = Promise.resolve(receipt);
    decide.mockReturnValue(result);

    expect(dismissReview(sb, input)).toBe(result);
    expect(decide).toHaveBeenCalledExactlyOnceWith(sb, {
      ...input,
      decision: { action: 'reject' },
    });
    await expect(result).resolves.toBe(receipt);
  });

  it('cannot accept an approval even when a caller bypasses the input type', async () => {
    decide.mockResolvedValue({ status: 'rejected' });

    // @ts-expect-error Chat cannot supply a review decision.
    await dismissReview(sb, { ...input, decision: { action: 'approve_items', items: [] } });

    expect(decide).toHaveBeenCalledExactlyOnceWith(sb, {
      ...input,
      decision: { action: 'reject' },
    });
  });

  it('preserves the shared error class and refusal', async () => {
    const error = new DecisionError('already_reviewed', 'Already reviewed');
    decide.mockRejectedValue(error);

    expect(ReviewDecisionError).toBe(DecisionError);
    await expect(dismissReview(sb, input)).rejects.toBe(error);
  });
});
