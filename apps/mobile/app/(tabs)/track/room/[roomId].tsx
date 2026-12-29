import { useLocalSearchParams, useRouter } from 'expo-router';

import { RoomDetailScreen } from '../../../../src/features/locations/room-detail-screen';
import { UnavailableRouteScreen } from '../../../../src/features/track/unavailable-route-screen';
import { toRouterHref } from '../../../../src/lib/navigation/destination';
import { goBackOrReplace } from '../../../../src/lib/navigation/go-back-or-replace';
import { encodeRouteUuid, parseRouteUuid } from '../../../../src/lib/navigation/route-id';
import { useSessionBootstrap } from '../../../../src/providers/session-bootstrap-provider';

export default function RoomRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  const { roomId } = useLocalSearchParams<{ roomId?: string | string[] }>();
  const validRoomId = parseRouteUuid(roomId);
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  const onBack = () => goBackOrReplace(router, { pathname: '/track', params: { tab: 'rooms' } });

  if (!ready || state.bootstrap.organization === null) return null;
  if (validRoomId === null) {
    return (
      <UnavailableRouteScreen
        description="This room link is invalid. Return to Rooms and choose the room again."
        onBack={onBack}
        title="Room unavailable"
      />
    );
  }
  return (
    <RoomDetailScreen
      bootstrap={state.bootstrap}
      onBack={onBack}
      onCountRoom={(roomId, mode) =>
        router.push({ pathname: '/track/recount', params: { room: encodeRouteUuid(roomId), mode } })
      }
      onItemPress={(itemId) => router.push(toRouterHref({ screen: 'item', itemId }))}
      roomId={validRoomId}
    />
  );
}
