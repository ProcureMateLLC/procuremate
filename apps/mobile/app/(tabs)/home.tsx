import { createHomeSnapshots, LiveHomeScreen } from '../../src/features/home/home-screen';
import { useMobileRuntime } from '../../src/providers/app-providers';
import { useSessionBootstrap } from '../../src/providers/session-bootstrap-provider';

export default function HomeRoute() {
  const { state } = useSessionBootstrap();
  const runtime = useMobileRuntime();

  if (state.status !== 'ready' && state.status !== 'offline_cached') return null;
  if (state.bootstrap.organization === null) return null;

  return (
    <LiveHomeScreen
      bootstrap={state.bootstrap}
      snapshots={runtime === null ? null : createHomeSnapshots(runtime.snapshots)}
    />
  );
}
