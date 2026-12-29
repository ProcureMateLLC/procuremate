import { useLocalSearchParams, useRouter } from 'expo-router';

import {
  ReviewRecordScreen,
  ReviewUnavailableScreen,
} from '../../../../../src/features/review/review-record-screen';
import { parseReviewSource, toRouterHref } from '../../../../../src/lib/navigation/destination';
import { parseRouteUuid } from '../../../../../src/lib/navigation/route-id';
import { useSessionBootstrap } from '../../../../../src/providers/session-bootstrap-provider';

export default function ReviewRecordRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  const { reviewId, source } = useLocalSearchParams<{
    reviewId?: string | string[];
    source?: string | string[];
  }>();
  const validSource = parseReviewSource(source);
  const validReviewId = parseRouteUuid(reviewId);
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  // Always the list, never history: a cold deep link has nothing behind it,
  // and after a decision the list is what shows the queue as it now stands.
  const toList = () => router.replace({ pathname: '/track/review' });

  if (!ready || state.bootstrap.organization === null) return null;
  if (validSource === null || validReviewId === null) {
    return <ReviewUnavailableScreen onBack={toList} />;
  }
  return (
    <ReviewRecordScreen
      bootstrap={state.bootstrap}
      onBack={toList}
      onDecided={toList}
      onOpenItem={(itemId) => router.push(toRouterHref({ screen: 'item', itemId }))}
      reviewId={validReviewId}
      source={validSource}
    />
  );
}
