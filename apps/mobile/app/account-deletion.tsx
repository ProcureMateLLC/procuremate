import { useRouter } from 'expo-router';
import { AccountDeletionScreen } from '../src/features/settings/account-deletion-screen';
import {
  cancelAccountDeletion,
  loadAccountDeletion,
  requestAccountDeletion,
} from '../src/lib/api/account-deletion';
import { goBackOrReplace } from '../src/lib/navigation/go-back-or-replace';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function AccountDeletionRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  if (
    state.status !== 'ready' &&
    state.status !== 'offline_cached' &&
    state.status !== 'onboarding'
  )
    return null;
  return (
    <AccountDeletionScreen
      key={state.bootstrap.user.id}
      email={state.bootstrap.user.email}
      load={loadAccountDeletion}
      request={requestAccountDeletion}
      cancel={cancelAccountDeletion}
      onBack={() =>
        goBackOrReplace(router, state.status === 'onboarding' ? '/(onboarding)' : '/settings')
      }
    />
  );
}
