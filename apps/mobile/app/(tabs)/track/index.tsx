import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect } from 'react';

import { parseTrackParams, replaceTrackParams } from '../../../src/features/track/track-params';
import { TrackScreen } from '../../../src/features/track/track-screen';
import { mobileWebHandoff } from '../../../src/lib/api/web-handoff';
import { useSessionBootstrap } from '../../../src/providers/session-bootstrap-provider';

export default function TrackRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  const searchParams: Record<string, string | string[] | undefined> = useLocalSearchParams();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  const params = parseTrackParams(searchParams);

  useEffect(() => {
    if (ready && state.bootstrap.organization !== null && params === null) {
      replaceTrackParams(router, { tab: 'inventory' });
    }
  }, [params, ready, router, state]);

  if (!ready || state.bootstrap.organization === null) return null;
  return (
    <TrackScreen
      bootstrap={state.bootstrap}
      onOpenReviewHandoff={
        state.status === 'ready' && state.bootstrap.capabilities.web_handoff
          ? () => mobileWebHandoff.open('inventory-review')
          : undefined
      }
      params={params ?? { tab: 'inventory' }}
    />
  );
}
