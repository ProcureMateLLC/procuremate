'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Spinner } from '@/components/ui/spinner';

/**
 * "Check again" for an offline helper, or for a camera whose helper sees video
 * but is not reading.
 *
 * Re-reads the cloud heartbeat state. ProcureMate deliberately does not probe
 * localhost from an HTTPS page: browsers gate that background request behind
 * local-network permissions and can make a healthy Helper look stopped.
 *
 * The outcome has to be said out loud. A refresh that finds the helper still silent
 * re-renders a page identical to the one already on screen, so the button read as
 * broken — the previous "Last checked 9:02 PM" caption answered a question nobody
 * asked (when *you* looked) and never the one they did (what did it find). Comparing
 * the heartbeat across the refresh turns the click into an answer either way.
 */
export function HelperRecheckButton({
  label,
  lastHeartbeatAt,
  notReading = false,
}: {
  label: string;
  /** Moves when the helper reports in; unchanged across a refresh means still silent. */
  lastHeartbeatAt: string | null;
  /**
   * The row is a Helper that reports in but is not reading. Its heartbeat moves
   * either way, so the answer is whether the row still says so: this button is
   * only rendered while it does, and a camera reading again drops it.
   */
  notReading?: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [checking, setChecking] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);
  const [heartbeatAtClick, setHeartbeatAtClick] = useState<string | null>(null);

  // The refresh is what re-renders the parent with a new heartbeat, so the
  // verdict can only be read once the transition settles — adjusted during render (the documented pattern) instead of a setState-only effect (react-hooks/set-state-in-effect).
  if (checking && !pending) {
    setChecking(false);
    setOutcome(
      notReading
        ? 'Still not reading.'
        : lastHeartbeatAt !== heartbeatAtClick
          ? 'The camera runtime reported in.'
          : 'Still not reporting.',
    );
  }

  return (
    <div className="flex flex-col items-start gap-1">
      <button
        type="button"
        className="pm-btn"
        aria-busy={pending || checking}
        onClick={() => {
          if (pending || checking) return;
          setOutcome(null);
          setHeartbeatAtClick(lastHeartbeatAt);
          setChecking(true);
          startTransition(() => router.refresh());
        }}
      >
        {pending || checking ? <Spinner size="sm" label="Checking" /> : null}
        {label}
      </button>
      {outcome ? (
        <span className="text-xs text-ink-3" role="status">
          {outcome}
        </span>
      ) : null}
    </div>
  );
}
