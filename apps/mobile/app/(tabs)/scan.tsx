import { ScanScreen } from '../../src/features/scan/scan-screen';
import { useSessionBootstrap } from '../../src/providers/session-bootstrap-provider';

export default function ScanRoute() {
  const { state } = useSessionBootstrap();
  if (
    (state.status !== 'ready' && state.status !== 'offline_cached') ||
    state.bootstrap.organization === null
  )
    return null;
  return <ScanScreen bootstrap={state.bootstrap} offline={state.status === 'offline_cached'} />;
}
