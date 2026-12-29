import { useRouter } from 'expo-router';
import { SuppliersScreen } from '../src/features/suppliers/suppliers-screen';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function SuppliersRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  if (
    (state.status !== 'ready' && state.status !== 'offline_cached') ||
    !state.bootstrap.organization
  )
    return null;
  return (
    <SuppliersScreen
      bootstrap={state.bootstrap}
      online={state.status === 'ready'}
      onBack={() => {
        if (router.canGoBack()) router.back();
        else router.replace('/settings');
      }}
    />
  );
}
