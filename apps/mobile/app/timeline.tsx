import { useRouter } from 'expo-router';

import { TimelineScreen } from '../src/features/timeline/timeline-screen';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function TimelineRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  if (!ready || state.bootstrap.organization === null) return null;
  return (
    <TimelineScreen
      bootstrap={state.bootstrap}
      onItemPress={(itemId) =>
        router.push({ pathname: '/track/item/[itemId]', params: { itemId } })
      }
      onRoomPress={(roomId) =>
        router.push({ pathname: '/track/room/[roomId]', params: { roomId } })
      }
      onBack={() => {
        if (router.canGoBack()) router.back();
        else router.replace('/home');
      }}
    />
  );
}
