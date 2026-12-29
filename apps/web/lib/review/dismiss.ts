import { decideReview } from '@/lib/review/decide';

export { ReviewDecisionError } from '@/lib/review/decide';

export type DismissInput = Omit<Parameters<typeof decideReview>[1], 'decision'>;

/**
 * The only review decision chat may make: Nothing changed.
 * It cannot approve, name an item or add to a room.
 */
export function dismissReview(
  sb: Parameters<typeof decideReview>[0],
  input: DismissInput,
): ReturnType<typeof decideReview> {
  return decideReview(sb, { ...input, decision: { action: 'reject' } });
}
