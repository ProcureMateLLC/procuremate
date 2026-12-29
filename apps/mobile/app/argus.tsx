import { useLocalSearchParams, useRouter } from 'expo-router';
import type { FollowUpDestination } from '@procuremate/shared-types';
import { Alert } from 'react-native';

import { ArgusOfflineScreen, ArgusScreen } from '../src/features/argus/argus-screen';
import { isArgusSeedPromptKey } from '../src/features/argus/seed-prompts';
import { goBackOrReplace } from '../src/lib/navigation/go-back-or-replace';
import { toRouterHref } from '../src/lib/navigation/destination';
import { mobileWebHandoff } from '../src/lib/api/web-handoff';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function ArgusRoute() {
  const router = useRouter();
  const params = useLocalSearchParams<{
    prompt?: string | string[];
    query?: string | string[];
    action?: string | string[];
  }>();
  const { state } = useSessionBootstrap();
  const onBack = () => goBackOrReplace(router, '/home');
  const onOpenDestination = (destination: FollowUpDestination) => {
    if (destination.kind === 'item') {
      router.push(toRouterHref({ screen: 'item', itemId: destination.itemId }));
      return;
    }
    if (destination.mobile.kind === 'native') {
      router.push(toRouterHref(destination.mobile.destination));
      return;
    }
    void mobileWebHandoff.open(destination.mobile.destination).catch(() => {
      Alert.alert('Could not open that page', 'Check your connection and try again.');
    });
  };

  if (state.status === 'offline_cached') return <ArgusOfflineScreen onBack={onBack} />;
  if (state.status !== 'ready' || state.bootstrap.organization === null) return null;

  return (
    <ArgusScreen
      bootstrap={state.bootstrap}
      onBack={onBack}
      onOpenDestination={onOpenDestination}
      entryQuery={typeof params.query === 'string' ? params.query : undefined}
      entryAction={
        params.action === 'history' || params.action === 'new' ? params.action : undefined
      }
      onEntryConsumed={() => router.setParams({ query: undefined, action: undefined })}
      onSeedPromptConsumed={() => router.setParams({ prompt: undefined })}
      seedPromptKey={isArgusSeedPromptKey(params.prompt) ? params.prompt : null}
    />
  );
}
