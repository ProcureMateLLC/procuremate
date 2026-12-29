import Link from 'next/link';
import { Camera, Lock, Eye, Database, FileX, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { SiteHeader } from '@/components/marketing/site-header';
import { SiteFooter } from '@/components/marketing/site-footer';
import { Eyebrow } from '@/components/marketing/eyebrow';
import { FadeIn } from '@/components/marketing/fade-in';
import { TexturePanel } from '@/components/marketing/texture-panel';
import {
  CAMERA_CLIP_ANALYSIS_DETAIL,
  CAMERA_LIVE_VIEW_DETAIL,
} from '@/lib/camera/camera-privacy-copy';

export const metadata = {
  title: 'Security & Privacy — ProcureMate',
  description:
    'Privacy-first inventory tracking. Camera placement rules, encryption, tenant isolation, and no continuous video off-site — by design.',
};

const PILLARS = [
  {
    Icon: Camera,
    title: 'Storage & supply rooms only',
    body: 'Cameras live in inventory areas only — never customer-facing, sleeping, or PHI-sensitive spaces. Setup guides and signage included.',
  },
  {
    Icon: Eye,
    title: 'No facial recognition. Ever.',
    body: "We don't identify people. Local hand positions detect shelf actions, and cloud recognition identifies products. Clips can include people near the shelf; they are not automatically masked.",
  },
  {
    Icon: FileX,
    title: 'Camera clips, not video',
    body: `${CAMERA_CLIP_ANALYSIS_DETAIL} Clips use authenticated HTTPS. Continuous video is not sent to ProcureMate’s cloud. Authorized setup previews can be viewed on a phone over the facility network. ${CAMERA_LIVE_VIEW_DETAIL}`,
  },
  {
    Icon: Lock,
    title: 'Credentials stay on-site',
    body: "Security-camera credentials remain in ProcureMate Desktop's operating system keychain and never traverse ProcureMate's cloud. Cloud-bound camera results and clips use authenticated HTTPS.",
  },
  {
    Icon: Database,
    title: 'Strict tenant isolation',
    body: "Postgres row-level security enforced on every query. Your organization's data never touches another's.",
  },
  {
    Icon: ShieldCheck,
    title: 'One-click controls',
    body: 'Pause monitoring with one click. Revoke a teammate’s access immediately. Audit log of every event.',
  },
];

const VERTICAL_NOTES = [
  {
    title: 'Pharmacies & clinics',
    body: 'Cameras must not be placed where PHI is visible. Setup guides keep the lens away from prep counters and labels.',
  },
  {
    title: 'Shelters & food banks',
    body: 'Supply room only — never sleeping, bathroom, or recipient pickup areas. Signage template provided per vertical.',
  },
  {
    title: 'Grocery & restaurants',
    body: 'Post the included signage in monitored areas. Print it from camera setup or Camera settings; the wording fits your type of business.',
  },
];

export default function SecurityPage() {
  return (
    <div className="min-h-screen bg-background text-foreground">
      <SiteHeader />

      {/* Hero */}
      <section className="relative overflow-hidden bg-gradient-to-b from-aqua-tint via-white to-white">
        <div className="container py-20 md:py-28">
          <FadeIn>
            <div className="mx-auto max-w-3xl text-center">
              <Eyebrow>Security &amp; privacy</Eyebrow>
              <h1 className="mt-4 text-h1 font-black leading-[1.05] tracking-tight text-navy md:text-display">
                Privacy-first <span className="text-green">by design.</span>
              </h1>
              <p className="mx-auto mt-6 max-w-2xl text-body-lg text-navy-70">
                ProcureMate is built for places where trust matters most. We tell you the rules, and
                we follow them.
              </p>
            </div>
          </FadeIn>
        </div>
      </section>

      {/* Pillars */}
      <section className="bg-white">
        <div className="container py-20">
          <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
            {PILLARS.map((p, i) => (
              <FadeIn key={p.title} delayMs={i * 80}>
                <Card className="h-full rounded-xl p-8 transition-all hover:border-aqua hover:shadow-md">
                  <span
                    className="inline-flex h-12 w-12 items-center justify-center rounded-pill bg-aqua text-navy"
                    aria-hidden="true"
                  >
                    <p.Icon className="h-5 w-5" />
                  </span>
                  <h3 className="mt-5 text-h3 font-bold text-navy">{p.title}</h3>
                  <p className="mt-3 text-body text-navy-70">{p.body}</p>
                </Card>
              </FadeIn>
            ))}
          </div>
        </div>
      </section>

      {/* Vertical-specific notes */}
      <section className="bg-aqua-tint">
        <div className="container py-20">
          <FadeIn>
            <div className="mx-auto max-w-2xl text-center">
              <Eyebrow>Vertical-specific notes</Eyebrow>
              <h2 className="mt-4 text-h2 font-black tracking-tight text-navy">
                Different rooms, <span className="text-green">different rules.</span>
              </h2>
            </div>
          </FadeIn>
          <div className="mt-12 grid gap-6 md:grid-cols-3">
            {VERTICAL_NOTES.map((v) => (
              <FadeIn key={v.title}>
                <Card className="h-full rounded-xl p-6">
                  <h3 className="text-h4 font-bold text-navy">{v.title}</h3>
                  <p className="mt-2 text-body-sm text-navy-70">{v.body}</p>
                </Card>
              </FadeIn>
            ))}
          </div>
        </div>
      </section>

      {/* Numbered checklist for the rule-followers */}
      <section className="bg-white">
        <div className="container max-w-3xl py-20">
          <FadeIn>
            <Eyebrow>Universal rules</Eyebrow>
            <h2 className="mt-4 text-h2 font-black tracking-tight text-navy">
              The exact rules we hold ourselves to.
            </h2>
            <ol className="mt-8 space-y-4">
              {[
                'Cameras live in storage / supply areas only — never in customer-facing or private areas.',
                'No facial recognition. Ever.',
                `${CAMERA_CLIP_ANALYSIS_DETAIL} Continuous camera video is not sent to ProcureMate’s cloud. Shelf photos you choose to upload are also analyzed in the cloud.`,
                'Security-camera credentials stay on-site in ProcureMate Desktop’s operating system keychain.',
                'Cloud-bound camera results and clips use authenticated HTTPS.',
                'Strict tenant isolation enforced by Postgres row-level security.',
                'Pause monitoring with one click.',
                'Revoke a teammate’s access immediately — their past actions stay in your audit trail.',
                'Audit log of every event, queryable by you.',
              ].map((rule, i) => (
                <li
                  key={i}
                  className="flex items-start gap-4 rounded-lg border border-border bg-white p-4"
                >
                  <span
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-pill bg-aqua text-caption font-bold text-navy"
                    aria-hidden="true"
                  >
                    {i + 1}
                  </span>
                  <p className="text-body text-navy-80">{rule}</p>
                </li>
              ))}
            </ol>
          </FadeIn>
        </div>
      </section>

      {/* CTA */}
      <section className="relative overflow-hidden bg-navy text-white">
        <div aria-hidden="true" className="brand-pattern-navy absolute inset-0 opacity-25" />
        <TexturePanel
          texture="02"
          tone="aqua"
          className="absolute -bottom-24 -left-24 hidden h-[440px] w-[440px] opacity-20 md:block"
        />
        <div className="container relative py-24 text-center">
          <FadeIn>
            <h2 className="mx-auto max-w-3xl text-h1 font-black leading-[1.05] tracking-tight text-white md:text-[64px]">
              Trust, by <span className="text-aqua">default.</span>
            </h2>
            <div className="mt-10 flex flex-wrap justify-center gap-3">
              <Button asChild size="lg" className="px-8">
                <Link href="/signup">Start free trial →</Link>
              </Button>
              <Button
                asChild
                size="lg"
                variant="outline"
                className="border-white/30 bg-transparent text-white hover:bg-white/10 hover:text-white"
              >
                <Link href="/privacy">Read the privacy policy</Link>
              </Button>
            </div>
          </FadeIn>
        </div>
      </section>

      <SiteFooter />
    </div>
  );
}
