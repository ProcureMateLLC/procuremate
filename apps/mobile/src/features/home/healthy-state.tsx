import { StatePanel } from '../../components/ui/state-panel';

export function HealthyState() {
  return (
    <StatePanel
      description="No priority work is waiting for you right now."
      title="You're all caught up"
      tone="success"
    />
  );
}
