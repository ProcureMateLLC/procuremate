import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useState } from 'react';

import { CamerasScreen } from '../src/features/cameras/cameras-screen';
import { mobileWebHandoff } from '../src/lib/api/web-handoff';
import { supportsPhoneSetup } from '../src/lib/api/phone-camera-local';
import { goBackOrReplace } from '../src/lib/navigation/go-back-or-replace';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function CamerasRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  // Polling only while this screen is in front: pushing Review on top of it
  // (the "N to review" button) must not keep re-reading the hub underneath.
  const [focused, setFocused] = useState(false);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  const ready = state.status === 'ready' || state.status === 'offline_cached';

  if (!ready || state.bootstrap.organization === null) return null;
  return (
    <CamerasScreen
      bootstrap={state.bootstrap}
      canUseWebHandoff={state.status === 'ready' && state.bootstrap.capabilities.web_handoff}
      focused={focused}
      onBack={() => goBackOrReplace(router, '/home')}
      onScanRoom={(roomId) => router.push({ pathname: '/scan', params: { roomId } })}
      onOpenWebHandoff={(destination) => mobileWebHandoff.open(destination)}
      onReviewPress={() => router.push('/track/review')}
      onStartSetup={
        state.status === 'ready' && supportsPhoneSetup()
          ? () => router.push('/camera-setup')
          : undefined
      }
    />
  );
}
