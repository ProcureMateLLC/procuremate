import { useRouter } from 'expo-router';

import { AppScreen } from '../src/components/ui/app-screen';
import { StatePanel } from '../src/components/ui/state-panel';
import { PhoneSetupScreen } from '../src/features/camera-setup/phone-setup-screen';
import { goBackOrReplace } from '../src/lib/navigation/go-back-or-replace';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function CameraSetupRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  if (state.status === 'offline_cached')
    return (
      <AppScreen>
        <StatePanel
          title="Reconnect to set up a camera"
          description="Phone setup needs internet access and the facility Wi-Fi. Your existing cameras keep their settings."
          actionLabel="Back to cameras"
          onAction={() => goBackOrReplace(router, '/cameras')}
          tone="empty"
        />
      </AppScreen>
    );
  if (state.status !== 'ready' || state.bootstrap.organization === null) return null;
  return (
    <PhoneSetupScreen
      key={`${state.bootstrap.user.id}:${state.bootstrap.organization.id}`}
      bootstrap={state.bootstrap}
      onBack={() => goBackOrReplace(router, '/cameras')}
    />
  );
}
