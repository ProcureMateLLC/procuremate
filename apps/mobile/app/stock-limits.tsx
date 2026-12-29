import { useRouter } from 'expo-router';
import { StockLimitsScreen } from '../src/features/inventory/stock-limits-screen';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';
import { goBackOrReplace } from '../src/lib/navigation/go-back-or-replace';
export default function StockLimitsRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  if (
    (state.status !== 'ready' && state.status !== 'offline_cached') ||
    !state.bootstrap.organization
  )
    return null;
  return (
    <StockLimitsScreen
      bootstrap={state.bootstrap}
      onBack={() => goBackOrReplace(router, '/workspace')}
    />
  );
}
