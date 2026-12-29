'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Printer } from 'lucide-react';
import type { Vertical } from '@procuremate/shared-types';
import { buildMonitoringNotice } from '@/lib/signage/notice';
import type { MonitoringNoticeStep as NoticeStep } from '@/lib/signage/notice-step';
import { MonitoringNoticePoster } from '@/components/signage/monitoring-notice';
import { Button } from '@/components/ui/button';

/**
 * The monitoring notice inside the camera journey (PM-641): camera setup (the
 * wizard decides which legs show it) and Camera settings render it from
 * `decideMonitoringNoticeStep`. It is inline,
 * never a page-blocking dialog, so nothing outside the camera pages is
 * interrupted and a workspace without cameras never sees it.
 *
 * It fulfils the Terms step "You agree to post it in each monitored area": an
 * owner or manager previews and prints the notice,
 * then records the promise through `/api/signage/acknowledge`. When the workspace
 * promised to post an older notice (`reacknowledge`), the same step says the
 * notice changed and asks for the new one in place of the old. After that (and
 * for staff) it is a one-line reminder with a print link. Settings → Workspace
 * keeps the same print and PDF links.
 *
 * The preview carries no effective date, so the server and browser render the
 * same text; the printed `/notice` page and the PDF add today's date.
 *
 * Colors come from design.css tokens (the `.cam-notice-*` rules, `.cam-row-error`)
 * and the theme-aware <Button> primitive, so the step reads in dark mode too.
 * The poster stays white: it shows the printed sheet.
 */
export function MonitoringNoticeStep({
  step,
  vertical,
  facilityName,
  title = 'Post your monitoring notice',
}: {
  step: NoticeStep;
  vertical: Vertical;
  facilityName: string;
  /**
   * Heading of the full step; camera setup's completion card says "Before you
   * go…". A changed notice keeps its own heading, so nobody misses that it changed.
   */
  title?: string;
}) {
  const [acknowledgedNow, setAcknowledgedNow] = useState(false);
  const [checked, setChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savedRef = useRef<HTMLParagraphElement>(null);

  // The Acknowledge button unmounts on success; without this, focus fell to
  // <body> and nothing said the promise was saved.
  useEffect(() => {
    if (acknowledgedNow) savedRef.current?.focus();
  }, [acknowledgedNow]);

  if (step === 'hidden') return null;

  const printLink = (
    <Button asChild variant="secondary">
      <Link href="/notice" target="_blank">
        <Printer className="mr-1.5 h-4 w-4" aria-hidden="true" />
        Print notice
      </Link>
    </Button>
  );

  if (step === 'reprint' || acknowledgedNow) {
    return (
      <section className="cam-flow-card cam-notice-reminder" aria-label="Monitoring notice">
        {acknowledgedNow ? (
          <p ref={savedRef} role="status" tabIndex={-1}>
            <strong>Saved.</strong> You’ve agreed to post the monitoring notice where each camera
            can see it.
          </p>
        ) : (
          <p>Post a monitoring notice where each camera can see it.</p>
        )}
        {printLink}
      </section>
    );
  }

  async function acknowledge() {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch('/api/signage/acknowledge', { method: 'POST' });
      if (!res.ok) {
        setError('Could not save your acknowledgment. Please try again.');
        setSubmitting(false);
        return;
      }
      setAcknowledgedNow(true);
    } catch {
      setError('Could not reach the server. Please try again.');
      setSubmitting(false);
    }
  }

  const changed = step === 'reacknowledge';
  return (
    <section className="cam-flow-card" aria-labelledby="monitoring-notice-title">
      <h2 id="monitoring-notice-title" className="cam-flow-card-title">
        {changed ? 'The monitoring notice changed' : title}
      </h2>
      <p className="cam-flow-card-copy">
        {changed
          ? 'Print the new notice and post it in place of the old one in each camera’s area.'
          : 'Most areas with a camera require a posted notice. Print this and post it where your camera can see it, then confirm below. You can reprint it anytime from Settings.'}
      </p>
      <div className="cam-flow-card-body">
        <MonitoringNoticePoster
          notice={buildMonitoringNotice({ vertical, facilityName })}
          compact
        />

        <label className="cam-notice-promise">
          <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
          <span>I will post this notice in the monitored area.</span>
        </label>

        {error && (
          <p className="cam-row-error" role="alert">
            {error}
          </p>
        )}

        <div className="cam-notice-actions">
          {printLink}
          <Button onClick={() => void acknowledge()} disabled={!checked || submitting}>
            {submitting ? 'Saving…' : 'Acknowledge'}
          </Button>
        </div>
      </div>
    </section>
  );
}
