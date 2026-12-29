import { useRouter } from 'expo-router';

import { AiUsageScreen } from '../src/features/profile/ai-usage-screen';
import { goBackOrReplace } from '../src/lib/navigation/go-back-or-replace';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function AiUsageRoute() {
  const router = useRouter();
  const { state, retry } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  if (!ready || state.bootstrap.organization === null) return null;
  return (
    <AiUsageScreen
      bootstrap={state.bootstrap}
      offline={state.status === 'offline_cached'}
      onRetryConnection={retry}
      onBack={() => goBackOrReplace(router, '/settings')}
    />
  );
}
