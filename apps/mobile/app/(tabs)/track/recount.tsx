import { useLocalSearchParams, useRouter } from 'expo-router';

import { RecountScreen } from '../../../src/features/recount/recount-screen';
import { parseRecountTarget } from '../../../src/features/recount/route-params';
import { goBackOrReplace } from '../../../src/lib/navigation/go-back-or-replace';
import { useSessionBootstrap } from '../../../src/providers/session-bootstrap-provider';

/**
 * `/track/recount` walks the plan; `/track/recount?room=<id>` counts that one
 * room (opened from its detail). Done always lands on Track Rooms, where the
 * freshness the count just changed is shown.
 */
export default function RecountRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  const { room, mode } = useLocalSearchParams<{
    room?: string | string[];
    mode?: string | string[];
  }>();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  const toRooms = { pathname: '/track', params: { tab: 'rooms' } } as const;

  if (!ready || state.bootstrap.organization === null) return null;
  return (
    <RecountScreen
      bootstrap={state.bootstrap}
      canCapture={state.status === 'ready'}
      initialMode={mode === 'review' ? 'review' : 'edit'}
      onBack={() => goBackOrReplace(router, toRooms)}
      onDone={() => router.replace(toRooms)}
      target={parseRecountTarget(room)}
    />
  );
}
