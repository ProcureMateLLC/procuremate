import { useRouter } from 'expo-router';

import { LiveProfileScreen } from '../src/features/profile/live-profile-screen';
import { goBackOrReplace } from '../src/lib/navigation/go-back-or-replace';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function ProfileRoute() {
  const router = useRouter();
  const { state, retry } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  const bootstrap = ready ? state.bootstrap : null;
  if (bootstrap?.organization === null || bootstrap?.organization === undefined) return null;
  return (
    <LiveProfileScreen
      bootstrap={bootstrap}
      allowProfileChanges={state.status === 'ready'}
      onProfileSaved={retry}
      onBack={() => goBackOrReplace(router, '/more')}
      onOpenAdministration={(destination) =>
        router.push(destination === 'team' ? '/team' : '/billing')
      }
    />
  );
}
