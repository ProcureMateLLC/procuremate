import type { MobileReviewDecision, MobileReviewSource } from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { decideReview, loadReviewItem } from '../../lib/api/review';
import { mobileInvalidationPlan } from '../../lib/query/invalidation';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { isAlreadyReviewed } from './presentation';
import { ReviewCard } from './review-card';

/**
 * One camera record, reached by deep link (a push, a Today card, the Track
 * hand-off). The same card as the queue; once it is decided — by this person
 * or, on a 409, by someone else first — the caches refresh and the caller is
 * sent back to the list. A record the card closed another way (an add) stays on
 * what the card said it did until the person goes back: leaving at once would
 * drop that sentence with the screen.
 */
export function ReviewRecordScreen({
  bootstrap,
  onBack,
  onDecided,
  onDecideReview = decideReview,
  onOpenItem,
  reviewId,
  source,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  onBack: () => void;
  onDecided: () => void;
  onDecideReview?: typeof decideReview;
  onOpenItem?: (itemId: string) => void;
  reviewId: string;
  source: MobileReviewSource;
}>) {
  const theme = useAppTheme();
  const queryClient = useQueryClient();
  const [settled, setSettled] = useState<string | null>(null);
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const itemQuery = useQuery({
    queryKey: mobileProductQueryKey(scope, 'review-item', source, reviewId),
    queryFn: ({ signal }) => loadReviewItem(source, reviewId, { signal }),
  });
  const invalidate = () =>
    Promise.all(
      mobileInvalidationPlan(scope, 'review').map((queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    );
  const retry = () => {
    void itemQuery.refetch();
  };

  async function decide(decision: MobileReviewDecision) {
    try {
      await onDecideReview({ source, id: reviewId, decision });
    } catch (problem) {
      // Settled by someone else first: done, so the list shows what they did.
      // Any other 409 is the RPC refusing this decision — the record is still
      // waiting, so the card stays here with the server's reason.
      if (isAlreadyReviewed(problem)) {
        await invalidate();
        onDecided();
        return;
      }
      throw problem;
    }
    await invalidate();
    onDecided();
  }

  // Ahead of the record's own states: the refresh re-reads a record that is no
  // longer waiting, and that answer must not replace what the card said.
  if (settled !== null) return <ReviewSettledScreen notice={settled} onBack={onDecided} />;

  if (itemQuery.data === undefined) {
    if (itemQuery.isPending) return <ReviewRecordLoadingScreen onBack={onBack} />;
    if (isNotFound(itemQuery.error)) return <ReviewUnavailableScreen onBack={onBack} />;
    return <ReviewRecordFailureScreen error={itemQuery.error} onBack={onBack} onRetry={retry} />;
  }

  return (
    <AppScreen>
      <ScreenHeader title="Review a change" onBack={onBack} backLabel="Back to reviews" />
      <ScrollView
        contentContainerStyle={{ gap: theme.spacing.xl, padding: theme.spacing.xl }}
        showsVerticalScrollIndicator={false}
      >
        <ReviewCard
          bootstrap={bootstrap}
          canDecide={bootstrap.capabilities.review_decision}
          item={itemQuery.data}
          onDecide={decide}
          onOpenItem={onOpenItem}
          // An add closed the record: say what it did, then refresh behind it.
          onSettled={async (notice) => {
            setSettled(notice);
            await invalidate();
          }}
        />
      </ScrollView>
    </AppScreen>
  );
}

/**
 * The stale-link landing: the record was decided already, never existed for
 * this workspace, or the link itself is malformed. All three read the same
 * way on purpose — a deep link must never crash, and "no such record" is not
 * something the phone distinguishes from "already handled".
 */
export function ReviewUnavailableScreen({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <StatePanel
          actionLabel="Back to reviews"
          description="This camera change was already reviewed, or the link is out of date."
          onAction={onBack}
          title="Already decided"
          tone="success"
        />
      </View>
    </AppScreen>
  );
}

/**
 * What the card did to a record it closed itself (an add): the web says it in a
 * toast and the queue above its list; here it is the screen, with the way back.
 */
function ReviewSettledScreen({ notice, onBack }: Readonly<{ notice: string; onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <StatePanel
          actionLabel="Back to reviews"
          announce
          description={notice}
          onAction={onBack}
          title="Done"
          tone="success"
        />
      </View>
    </AppScreen>
  );
}

function ReviewRecordLoadingScreen({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.loading, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back to reviews" onPress={onBack} variant="quiet" />
        <View
          accessibilityLabel="Loading camera change"
          accessibilityRole="progressbar"
          style={[
            styles.skeleton,
            { backgroundColor: theme.colors.surfaceMuted, borderRadius: theme.radii.lg },
          ]}
        />
      </View>
    </AppScreen>
  );
}

function ReviewRecordFailureScreen({
  error,
  onBack,
  onRetry,
}: Readonly<{ error: unknown; onBack: () => void; onRetry: () => void }>) {
  const theme = useAppTheme();
  const offline = isApiProblem(error) && error.kind === 'offline';
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back to reviews" onPress={onBack} variant="quiet" />
        <StatePanel
          actionLabel="Try again"
          description={
            offline
              ? 'Connect to the internet to load this camera change.'
              : (problemMessage(error) ?? 'ProcureMate could not load this camera change.')
          }
          onAction={onRetry}
          title={offline ? "You're offline" : 'Change could not load'}
          tone={offline ? 'offline' : 'error'}
        />
      </View>
    </AppScreen>
  );
}

function isNotFound(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'not_found';
}

function problemMessage(error: unknown): string | undefined {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : undefined;
}

const styles = StyleSheet.create({
  centered: {
    flex: 1,
    justifyContent: 'center',
  },
  loading: {
    flex: 1,
  },
  skeleton: {
    height: 320,
  },
});
