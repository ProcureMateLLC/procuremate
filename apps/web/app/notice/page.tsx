import { requireSession } from '@/lib/auth/session';
import { buildMonitoringNotice } from '@/lib/signage/notice';
import { MonitoringNoticePoster } from '@/components/signage/monitoring-notice';
import { PrintButton } from '@/components/signage/print-button';
import { BackToAppLink } from '@/components/signage/back-to-app-link';
import { Button } from '@/components/ui/button';

export const dynamic = 'force-dynamic';

/**
 * Printable monitoring notice for the org's vertical. Serves both "print" and
 * "save as PDF" (via the browser print dialog). The controls are `print:hidden`
 * so a print yields just the poster. A direct PDF download is also offered.
 */
export default async function NoticePage() {
  const session = await requireSession();
  const notice = buildMonitoringNotice({
    vertical: session.vertical,
    facilityName: session.organizationName,
    date: new Date().toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    }),
  });

  return (
    <div className="min-h-screen bg-white px-4 py-10">
      <div className="mx-auto max-w-2xl">
        <BackToAppLink />
        <div className="mb-8 flex flex-wrap items-center justify-between gap-3 print:hidden">
          <div>
            <h1 className="text-h3 font-bold text-navy">Monitoring notice</h1>
            <p className="text-body-sm text-navy-60">
              Print this and post it where your camera can see it.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button asChild variant="secondary">
              <a href="/api/signage/pdf">Download PDF</a>
            </Button>
            <PrintButton />
          </div>
        </div>

        <MonitoringNoticePoster notice={notice} />

        <p className="mt-8 text-center text-tiny text-navy-50 print:hidden">
          Wording is provided as a convenience and is not legal advice. Confirm your local posting
          requirements.
        </p>
      </div>
    </div>
  );
}
