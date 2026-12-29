import Link from 'next/link';
import { BookOpen, Camera, Sparkles, ShieldCheck, FileText, LifeBuoy, Bug } from 'lucide-react';
import { requireSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { CAMERA_CLIP_ANALYSIS_DETAIL } from '@/lib/camera/camera-privacy-copy';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import webPkg from '../../../package.json';

export const metadata = {
  title: 'Read me — ProcureMate',
  description: 'What ProcureMate is, how it works, and where to get help.',
};

const HOW_IT_WORKS = [
  {
    Icon: Camera,
    title: 'Choose the camera and shelf area',
    body: 'Connect an ONVIF/RTSP network camera in ProcureMate Desktop, assign its room, and select the shelf area it should monitor.',
  },
  {
    Icon: Sparkles,
    title: 'The camera builds evidence',
    body: `The embedded network-camera monitor watches the selected shelf area on the computer it runs on. ${CAMERA_CLIP_ANALYSIS_DETAIL} Continuous video never leaves that machine.`,
  },
  {
    Icon: BookOpen,
    title: 'Review the proposed change',
    body: 'Every proposed inventory change from a camera sits behind the review gate. Counts change only after that gate accepts the result; network-camera auto-apply is off by default.',
  },
];

const QUICK_LINKS = [
  {
    Icon: Camera,
    title: 'Add a camera',
    body: 'Connect an ONVIF/RTSP camera in ProcureMate Desktop. Assign its room and select the shelf area to monitor.',
    href: '/camera/connect',
  },
  {
    Icon: Sparkles,
    title: 'Talk to Argus',
    body: 'Ask Argus for stock counts, reorder suggestions, or weekly reports in plain English.',
    href: '/ai',
  },
  {
    Icon: FileText,
    title: 'Upload an invoice',
    body: 'Drop a PDF or photo — we OCR the line items and reconcile them with your inventory.',
    href: '/inventory?add=1',
  },
  {
    Icon: ShieldCheck,
    title: 'Review settings',
    body: 'Manage members, retention, notifications, and your monthly AI cap.',
    href: '/settings',
  },
];

export default async function ReadmePage() {
  const session = await requireSession();
  // Owners and managers add cameras; /camera/connect sends staff straight back to
  // /camera, so staff are not offered a link they cannot use.
  const quickLinks = canAdminister(session.role)
    ? QUICK_LINKS
    : QUICK_LINKS.filter((link) => link.href !== '/camera/connect');

  return (
    <main>
      <div className="page-hero">
        <div>
          <h1>Read me</h1>
          <div className="page-hero-sub">
            What ProcureMate is, how it works, and where to go next.
          </div>
        </div>
        <Badge variant="outline" className="text-xs">
          v{webPkg.version}
        </Badge>
      </div>

      <div className="space-y-8 px-6 pb-10">
        <Card>
          <CardContent className="space-y-3 p-6">
            <h2 className="text-h3 font-bold text-ink">The short version</h2>
            <p className="text-body text-ink-2">
              ProcureMate turns camera evidence from a selected shelf area into proposed inventory
              changes. ProcureMate Desktop monitors your ONVIF/RTSP network cameras continuously.
              You confirm or correct the proposed change before the ledger updates — no barcode
              scanner or clipboard required.
            </p>
          </CardContent>
        </Card>

        <section>
          <h2 className="mb-4 text-h3 font-bold text-ink">How it works</h2>
          <div className="grid gap-4 md:grid-cols-3">
            {HOW_IT_WORKS.map((step, i) => (
              <Card key={step.title}>
                <CardContent className="space-y-3 p-6">
                  <div className="flex items-center gap-3">
                    <span
                      className="inline-flex h-9 w-9 items-center justify-center rounded-pill bg-aqua text-primary-foreground"
                      aria-hidden="true"
                    >
                      <step.Icon className="h-4 w-4" />
                    </span>
                    <span className="text-caption font-bold uppercase tracking-wider text-ink-3">
                      Step {i + 1}
                    </span>
                  </div>
                  <h3 className="text-h4 font-bold text-ink">{step.title}</h3>
                  <p className="text-body-sm text-ink-2">{step.body}</p>
                </CardContent>
              </Card>
            ))}
          </div>
        </section>

        <section>
          <h2 className="mb-4 text-h3 font-bold text-ink">Where to go next</h2>
          <div className="grid gap-4 md:grid-cols-2">
            {quickLinks.map((q) => (
              <Link key={q.href + q.title} href={q.href} className="group">
                <Card className="h-full transition-colors group-hover:border-aqua">
                  <CardContent className="flex items-start gap-4 p-6">
                    <span
                      className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-pill bg-aqua/15 text-ink"
                      aria-hidden="true"
                    >
                      <q.Icon className="h-5 w-5" />
                    </span>
                    <div className="space-y-1">
                      <h3 className="text-h4 font-bold text-ink">{q.title}</h3>
                      <p className="text-body-sm text-ink-2">{q.body}</p>
                    </div>
                  </CardContent>
                </Card>
              </Link>
            ))}
          </div>
        </section>

        <section>
          <h2 className="mb-4 text-h3 font-bold text-ink">Privacy posture</h2>
          <Card>
            <CardContent className="space-y-2 p-6">
              <ul className="ml-5 list-disc space-y-2 text-body-sm text-ink-2">
                <li>
                  The network-camera monitor processes video on the facility computer. When it
                  detects a shelf action, it may send short image clips of the selected area and
                  nearby context through ProcureMate&apos;s cloud to Google Gemini to identify the
                  product. Clips may include hands or people. Continuous video never leaves that
                  machine.
                </li>
                <li>
                  Clips and results travel over authenticated HTTPS to ProcureMate. Local review
                  pictures stop being available after seven days, or sooner at the 400-event limit.
                  Google may retain API prompts, context and responses for up to 55 days for abuse
                  monitoring.
                </li>
                <li>
                  Shelf photos you upload yourself (photo, batch, or mobile scans) are identified by
                  Anthropic&apos;s Claude.
                </li>
                <li>No facial recognition.</li>
                <li>
                  Camera results remain proposed inventory changes behind the review gate.
                  Network-camera auto-apply is off by default.
                </li>
                <li>
                  Security-camera credentials stay on-site in ProcureMate Desktop&apos;s operating
                  system keychain.
                </li>
                <li>
                  Postgres row-level security enforces strict tenant isolation on every query.
                </li>
                <li>Pause monitoring with one click. Revoke a teammate’s access immediately.</li>
              </ul>
              <div className="pt-2">
                <Link
                  href="/privacy"
                  className="text-body-sm font-medium text-ink underline decoration-aqua decoration-2"
                >
                  Read the full privacy policy →
                </Link>
              </div>
            </CardContent>
          </Card>
        </section>

        <section>
          <h2 className="mb-4 text-h3 font-bold text-ink">Need help?</h2>
          <div className="grid gap-4 md:grid-cols-2">
            <Card>
              <CardContent className="flex items-start gap-4 p-6">
                <span
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-pill bg-aqua/15 text-ink"
                  aria-hidden="true"
                >
                  <LifeBuoy className="h-5 w-5" />
                </span>
                <div className="space-y-1">
                  <h3 className="text-h4 font-bold text-ink">Email support</h3>
                  <p className="text-body-sm text-ink-2">
                    Replies within one business day from a real human on the team.
                  </p>
                  <a
                    href="mailto:support@procuremateai.com"
                    className="text-body-sm font-medium text-ink underline decoration-aqua decoration-2"
                  >
                    support@procuremateai.com
                  </a>
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="flex items-start gap-4 p-6">
                <span
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-pill bg-aqua/15 text-ink"
                  aria-hidden="true"
                >
                  <Bug className="h-5 w-5" />
                </span>
                <div className="space-y-1">
                  <h3 className="text-h4 font-bold text-ink">Found a bug?</h3>
                  <p className="text-body-sm text-ink-2">
                    Include the time it happened and the camera or item involved — we&apos;ll trace
                    it from the audit log.
                  </p>
                  <a
                    href="mailto:support@procuremateai.com?subject=Bug%20report"
                    className="text-body-sm font-medium text-ink underline decoration-aqua decoration-2"
                  >
                    Report a bug →
                  </a>
                </div>
              </CardContent>
            </Card>
          </div>
        </section>
      </div>
    </main>
  );
}
