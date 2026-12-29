import { useRouter } from 'expo-router';
import { ManageLocationsScreen } from '../src/features/locations/manage-locations-screen';
import { goBackOrReplace } from '../src/lib/navigation/go-back-or-replace';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';
export default function LocationsRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  if (
    (state.status !== 'ready' && state.status !== 'offline_cached') ||
    !state.bootstrap.organization
  )
    return null;
  return (
    <ManageLocationsScreen
      bootstrap={state.bootstrap}
      online={state.status === 'ready'}
      onBack={() => goBackOrReplace(router, '/settings')}
    />
  );
}
