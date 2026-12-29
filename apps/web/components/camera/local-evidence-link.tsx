'use client';

import { useState } from 'react';
import { bridgeEvidenceUrl } from '@/lib/camera/bridge-client';
import { useToast } from '@/components/ui/toast';

/**
 * "View before & after" for a camera entry whose evidence lives on the
 * facility machine (PM-475).
 *
 * Review pictures are stored on the facility computer today: the helper keeps
 * them and serves its own local /evidence page. This button performs an
 * event-only handoff — mint a short-lived signed assertion for this event and
 * its producing helper, then open the helper's loopback page with it. This
 * allows reviewers to see pictures without granting camera setup access.
 * On any machine that is NOT the
 * facility computer the page cannot open; the copy sets that expectation up
 * front.
 */
export function LocalEvidenceLink({
  agentId,
  requestId,
  pairs,
  returnTo,
}: {
  /** The helper that produced (and stores the evidence for) this event. */
  agentId: string;
  /** The event's agent_request_id — the key the helper filed the pairs under. */
  requestId: string;
  pairs: number;
  returnTo?: string;
}) {
  const toast = useToast();
  const [opening, setOpening] = useState(false);

  async function open() {
    if (opening) return;
    setOpening(true);
    try {
      const res = await fetch('/api/ui/cameras/evidence-session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent_id: agentId, agent_request_id: requestId }),
      });
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        data?: { assertion?: string };
        error?: { message?: string };
      } | null;
      const assertion = body?.data?.assertion;
      if (!res.ok || !body?.ok || !assertion) {
        toast.error(
          'Could not authorize the evidence page',
          body?.error?.message ?? 'Try again, or check that you can review camera events.',
        );
        return;
      }
      // A user-initiated navigation to the helper's loopback page — never a
      // background fetch (see bridge-client.ts). Off the facility computer
      // there is nothing listening and the tab shows the browser's
      // can't-connect page, which the caption below pre-explains.
      window.open(
        `${bridgeEvidenceUrl(requestId)}#assertion=${encodeURIComponent(assertion)}${returnTo ? `&returnTo=${encodeURIComponent(returnTo)}` : ''}`,
        '_blank',
        'noopener',
      );
    } catch {
      toast.error('Could not authorize the evidence page', 'Check your connection and try again.');
    } finally {
      setOpening(false);
    }
  }

  return (
    <div className="inv-camera-review-local-evidence">
      <button type="button" className="pm-btn" onClick={() => void open()} disabled={opening}>
        {opening ? 'Opening…' : `View before & after (${pairs} ${pairs === 1 ? 'spot' : 'spots'})`}
      </button>
      <small>Review pictures are stored on the facility computer today — open from there.</small>
    </div>
  );
}
