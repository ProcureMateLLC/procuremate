import type { MobileReviewDecision, MobileReviewItem } from '@procuremate/shared-types';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Image, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenModal } from '../../components/ui/screen-modal';
import { Icon } from '../../components/ui/icon';
import { StatusPill } from '../../components/ui/status-pill';
import { notificationTimeLabel } from '../notifications/presentation';
import { ScreenHeader } from '../../components/ui/screen-header';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { decideReview, loadReviewPage } from '../../lib/api/review';
import { mobileInvalidationPlan } from '../../lib/query/invalidation';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { changeLabel, isAlreadyReviewed } from './presentation';
import { ReviewCard } from './review-card';

// Matches PENDING_INFERENCE_READ_LIMIT in apps/web/lib/agent/result-routing.ts.
// The unchanged mobile contract cannot flag a floor: filtered reviewable rows
// below this limit still look exact, while an exact combined inference/webcam
// total at or above it also receives the floor label.
const REVIEW_TOTAL_FLOOR = 1000;

/** One key per record across both sources — the two id spaces do not overlap, but the source is part of the identity anyway. */
function recordKey(item: Pick<MobileReviewItem, 'id' | 'source'>): string {
  return `${item.source}:${item.id}`;
}

/**
 * The camera review queue, oldest first, with one row opening each record. A decided record
 * leaves the list locally and every `review` cache family refreshes, so Today,
 * the Track badge, and the item it touched all agree with what was just done.
 */
export function ReviewScreen({
  bootstrap,
  onBack,
  onDecideReview = decideReview,
  onOpenItem,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  onBack?: () => void;
  onDecideReview?: typeof decideReview;
  /** Opens an item's page; the open card closes first, so the page is not under it. */
  onOpenItem?: (itemId: string) => void;
}>) {
  const theme = useAppTheme();
  const queryClient = useQueryClient();
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const canDecide = bootstrap.capabilities.review_decision;
  const reviewQuery = useInfiniteQuery({
    queryKey: mobileProductQueryKey(scope, 'review'),
    queryFn: ({ pageParam, signal }) => loadReviewPage({ cursor: pageParam }, { signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  // Records decided on this screen, hidden until the server stops returning
  // them. Counted against the total only while the server still lists them,
  // so a refetch that has already dropped a record does not subtract it twice.
  const [decided, setDecided] = useState<ReadonlySet<string>>(() => new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const fetched = dedupeRecords(reviewQuery.data?.pages.flatMap((page) => page.items) ?? []);
  const items = fetched.filter((item) => !decided.has(recordKey(item)));
  const selectedItem = items.find((item) => recordKey(item) === selectedKey) ?? null;
  const hidden = fetched.length - items.length;
  const total = Math.max(0, (reviewQuery.data?.pages[0]?.total ?? fetched.length) - hidden);

  const invalidate = () =>
    Promise.all(
      mobileInvalidationPlan(scope, 'review').map((queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    );
  const markDecided = (item: MobileReviewItem) => {
    setDecided((current) => new Set([...current, recordKey(item)]));
    setSelectedKey(null);
  };
  const retry = () => {
    void reviewQuery.refetch();
  };
  const loadMore = async (): Promise<void> => {
    await reviewQuery.fetchNextPage();
  };

  const decide = (item: MobileReviewItem) => async (decision: MobileReviewDecision) => {
    try {
      await onDecideReview({ source: item.source, id: item.id, decision });
    } catch (problem) {
      // Someone else (or an earlier copy of this same request) already decided
      // it: that is done, not failed. The refetch shows what they did. Any
      // other 409 is the RPC refusing this decision — nothing applied, the
      // record still waiting — so it stays on the card with the server's reason.
      if (isAlreadyReviewed(problem)) {
        markDecided(item);
        setNotice('Someone else already decided that one.');
        await invalidate();
        return;
      }
      throw problem;
    }
    setNotice(null);
    markDecided(item);
    await invalidate();
  };

  // Done another way than a decision (the card added the product to the room).
  const settle = (item: MobileReviewItem) => async (message: string) => {
    setNotice(message);
    markDecided(item);
    await invalidate();
  };

  if (reviewQuery.data === undefined) {
    if (reviewQuery.isPending) return <ReviewLoadingScreen onBack={onBack} />;
    return <ReviewFailureScreen error={reviewQuery.error} onBack={onBack} onRetry={retry} />;
  }

  return (
    <View style={{ flex: 1 }}>
      <View
        style={{ flex: 1 }}
        accessibilityElementsHidden={selectedItem !== null}
        importantForAccessibility={selectedItem ? 'no-hide-descendants' : 'auto'}
      >
        <AppScreen>
          <ScreenHeader title="Camera changes" onBack={onBack} backLabel="Back to Track" />
          <ScrollView
            contentContainerStyle={{ gap: theme.spacing.lg, padding: theme.spacing.lg }}
            refreshControl={
              <RefreshControl
                onRefresh={retry}
                refreshing={reviewQuery.isRefetching && !reviewQuery.isFetchingNextPage}
                tintColor={theme.colors.textMuted}
              />
            }
            showsVerticalScrollIndicator={false}
          >
            <View style={styles.heading}>
              <Text
                accessibilityRole="header"
                style={[theme.typography.title, { color: theme.colors.text }]}
              >
                Review
              </Text>
              {total > 0 ? (
                <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                  {`${total >= REVIEW_TOTAL_FLOOR ? `${REVIEW_TOTAL_FLOOR}+` : total} waiting`}
                </Text>
              ) : null}
            </View>
            {notice === null ? null : (
              <Text
                accessibilityLiveRegion="polite"
                style={[theme.typography.body, { color: theme.colors.textMuted }]}
              >
                {notice}
              </Text>
            )}
            {reviewQuery.isError && !reviewQuery.isFetchNextPageError ? (
              <StatePanel
                actionLabel="Try again"
                description={
                  isOffline(reviewQuery.error)
                    ? 'Connect to the internet to see the latest changes.'
                    : (problemMessage(reviewQuery.error) ?? 'This list may be out of date.')
                }
                onAction={retry}
                title={
                  isOffline(reviewQuery.error) ? "You're offline" : 'This list may be out of date'
                }
                tone={isOffline(reviewQuery.error) ? 'offline' : 'empty'}
              />
            ) : null}
            {items.length === 0 && !reviewQuery.isError ? (
              <StatePanel
                description={
                  reviewQuery.hasNextPage
                    ? 'Load more to check newer camera observations.'
                    : 'Nothing from the cameras is waiting on you. New changes will show up here.'
                }
                title={
                  reviewQuery.hasNextPage
                    ? 'More camera observations are waiting'
                    : "You're all caught up"
                }
                tone={reviewQuery.hasNextPage ? 'empty' : 'success'}
              />
            ) : (
              <View>
                {items.map((item) => (
                  <ReviewSummaryRow
                    item={item}
                    key={recordKey(item)}
                    onOpen={() => setSelectedKey(recordKey(item))}
                  />
                ))}
              </View>
            )}
            {reviewQuery.hasNextPage ? (
              <Button
                label="Load more"
                loading={reviewQuery.isFetchingNextPage}
                loadingLabel="Loading more"
                onPress={loadMore}
                variant="secondary"
              />
            ) : null}
            {reviewQuery.isFetchNextPageError ? (
              <StatePanel
                actionLabel="Try again"
                description={problemMessage(reviewQuery.error) ?? 'More changes could not load.'}
                onAction={loadMore}
                title="Could not load more"
                tone="error"
              />
            ) : null}
          </ScrollView>
        </AppScreen>
      </View>
      <ScreenModal
        visible={selectedItem !== null}
        animationType="slide"
        onRequestClose={() => setSelectedKey(null)}
      >
        <AppScreen>
          <ScreenHeader
            title="Review a change"
            onBack={() => setSelectedKey(null)}
            backLabel="Back to reviews"
          />
          <ScrollView contentContainerStyle={{ padding: theme.spacing.lg }}>
            {selectedItem ? (
              <ReviewCard
                bootstrap={bootstrap}
                canDecide={canDecide}
                item={selectedItem}
                key={recordKey(selectedItem)}
                onDecide={decide(selectedItem)}
                onOpenItem={
                  onOpenItem
                    ? (itemId) => {
                        setSelectedKey(null);
                        onOpenItem(itemId);
                      }
                    : undefined
                }
                onSettled={settle(selectedItem)}
              />
            ) : null}
          </ScrollView>
        </AppScreen>
      </ScreenModal>
    </View>
  );
}

function ReviewSummaryRow({
  item,
  onOpen,
}: Readonly<{ item: MobileReviewItem; onOpen: () => void }>) {
  const theme = useAppTheme();
  const summary = item.changes[0] ? changeLabel(item.changes[0]) : 'Check this capture';
  const where = item.roomName ?? item.cameraLabel;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Review change: ${summary}, ${where}`}
      onPress={onOpen}
      style={({ pressed }) => [
        styles.summaryRow,
        {
          borderBottomColor: theme.colors.border,
          paddingVertical: theme.spacing.lg,
          opacity: pressed ? 0.65 : 1,
        },
      ]}
    >
      {item.imageUrl ? (
        <Image
          source={{ uri: item.imageUrl }}
          resizeMode="cover"
          style={[styles.thumbnail, { borderRadius: theme.radii.md }]}
        />
      ) : (
        <View
          style={[
            styles.thumbnail,
            styles.placeholder,
            { borderRadius: theme.radii.md, backgroundColor: theme.colors.surfaceMuted },
          ]}
        >
          <Icon name="track" color={theme.colors.textMuted} size={26} />
        </View>
      )}
      <View style={styles.summaryText}>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>{summary}</Text>
        {item.changes.length > 1 ? (
          <Text
            style={[theme.typography.caption, { color: theme.colors.textMuted }]}
          >{`+${item.changes.length - 1} more changes`}</Text>
        ) : null}
        <Text
          style={[theme.typography.caption, { color: theme.colors.textMuted }]}
        >{`${where} · ${notificationTimeLabel(item.capturedAt)}`}</Text>
        <StatusPill label="Needs review" kind="review" />
      </View>
      <Icon name="chevron" color={theme.colors.textMuted} size={18} />
    </Pressable>
  );
}

/** Page-based cursors can overlap when the queue shifts under them; a record appears once. */
function dedupeRecords(items: readonly MobileReviewItem[]): MobileReviewItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = recordKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function ReviewLoadingScreen({ onBack }: Readonly<{ onBack?: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScreenHeader title="Camera changes" onBack={onBack} backLabel="Back to Track" />
      <View style={[styles.loading, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <View
          accessibilityLabel="Loading camera changes"
          accessibilityRole="progressbar"
          style={{ gap: theme.spacing.lg }}
        >
          {[0, 1, 2].map((index) => (
            <View
              key={index}
              style={[
                styles.skeleton,
                { backgroundColor: theme.colors.surfaceMuted, borderRadius: theme.radii.lg },
              ]}
            />
          ))}
        </View>
      </View>
    </AppScreen>
  );
}

function ReviewFailureScreen({
  error,
  onBack,
  onRetry,
}: Readonly<{ error: unknown; onBack?: () => void; onRetry: () => void }>) {
  const theme = useAppTheme();
  const offline = isOffline(error);
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScreenHeader title="Camera changes" onBack={onBack} backLabel="Back to Track" />
      <View style={[styles.centered, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <StatePanel
          actionLabel="Try again"
          description={
            offline
              ? 'Connect to the internet to see what the cameras noticed.'
              : (problemMessage(error) ?? 'ProcureMate could not load the camera changes.')
          }
          onAction={onRetry}
          title={offline ? "You're offline" : 'Changes could not load'}
          tone={offline ? 'offline' : 'error'}
        />
      </View>
    </AppScreen>
  );
}

function isOffline(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'offline';
}

function problemMessage(error: unknown): string | undefined {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : undefined;
}

const styles = StyleSheet.create({
  summaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    minHeight: 92,
  },
  summaryText: { flex: 1, gap: 5 },
  thumbnail: { width: 64, height: 64 },
  placeholder: { alignItems: 'center', justifyContent: 'center' },
  centered: {
    flex: 1,
    justifyContent: 'center',
  },
  heading: {
    gap: 4,
  },
  loading: {
    flex: 1,
  },
  skeleton: {
    height: 160,
  },
});
