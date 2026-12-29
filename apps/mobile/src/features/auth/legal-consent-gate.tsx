import type { MobileBootstrap } from '@procuremate/shared-types';
import { useQueryClient } from '@tanstack/react-query';
import { useMobileRuntime } from '../../providers/app-providers';
import { signOut } from '../../lib/auth/client';
import { unavailableCleanup } from '../../lib/auth/session-cleanup';
import { LegalConsentScreen } from './legal-consent-screen';

export function LegalConsentGate({
  bootstrap,
  version,
  onAccepted,
}: Readonly<{
  bootstrap: MobileBootstrap;
  version: string;
  onAccepted: () => void;
}>) {
  const runtime = useMobileRuntime();
  const queryClient = useQueryClient();
  async function onSignOut() {
    if (bootstrap.organization !== null) {
      if (!runtime) throw new Error('Secure sign out is unavailable');
      await signOut(
        runtime.createSignOutCleanup(
          { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
          { pushEnabled: bootstrap.capabilities.push_ios },
        ),
      );
    } else {
      await signOut({
        clearCaptureData: unavailableCleanup('no_workspace'),
        clearSnapshots: unavailableCleanup('no_workspace'),
        deregisterDevice: unavailableCleanup('no_workspace'),
        clearQueries: () => queryClient.clear(),
        clearPendingUiState: async () => {
          const { pendingNativeIntentStore } = await import('../../lib/navigation/native-intent');
          await pendingNativeIntentStore.take();
        },
      });
    }
  }
  return (
    <LegalConsentScreen
      userId={bootstrap.user.id}
      version={version}
      onAccepted={onAccepted}
      onSignOut={onSignOut}
    />
  );
}
