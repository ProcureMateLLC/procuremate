import Link from 'next/link';
import { CAMERA_PRIVACY_DETAIL } from '@/lib/camera/camera-privacy-copy';
import { CAMERA_LABEL_TEXT_RETENTION_DEFAULT_DAYS } from '@/lib/camera/label-text-retention';

export default function PrivacyPage() {
  return (
    <div className="container max-w-3xl py-12">
      <h1 className="text-h1 font-bold text-navy">Privacy policy</h1>
      <p className="mt-2 text-tiny font-medium uppercase tracking-wider text-navy-50">
        Last updated: October 22, 2026
      </p>

      <div className="prose prose-sm mt-8 max-w-none">
        <p>
          ProcureMate is a privacy-first inventory tracker. This page summarizes what we collect,
          why, and how we handle it. The full{' '}
          <Link href="/security" className="text-navy underline decoration-aqua decoration-2">
            security posture
          </Link>{' '}
          document covers infrastructure-level details.
        </p>

        <h2 className="mt-8 text-h3 font-bold text-navy">What we collect</h2>
        <ul className="ml-6 list-disc space-y-1 text-body-sm">
          <li>Account information you provide: name, email, organization name, business type.</li>
          <li>
            Security-camera credentials stored only in the operating-system keychain on the facility
            computer running ProcureMate Desktop’s embedded camera runtime (or a legacy standalone
            Helper during migration); they are not sent to ProcureMate&apos;s cloud.
          </li>
          <li>Inventory data you record (item names, counts, sources, notes).</li>
          <li>
            Invoice photos and PDF documents you submit, including vendor details, purchases, prices
            and totals; messages, search queries, attachments and support requests you send. These
            submissions can contain personal information, so include only what is needed.
          </li>
          <li>
            Still images you choose to submit for inventory detection: shelf photos from photo,
            batch, and mobile scans. Stored uploaded images use a 30-day default retention window.
          </li>
          <li>
            Snapshots from a webcam or a phone used as a camera in a web browser, taken before we
            discontinued browser camera capture. We no longer accept new ones; those already stored
            are deleted on the same 30-day default retention schedule.
          </li>
          <li>
            Short image clips from network cameras. {CAMERA_PRIVACY_DETAIL} When the camera AI reads
            text from a product label, the full label transcript is kept with that reading and
            cleared {CAMERA_LABEL_TEXT_RETENTION_DEFAULT_DAYS} days after the reading is reviewed or
            applied. The product it identified stays with your inventory records.
          </li>
          <li>Standard web logs (IP, user agent) for security and abuse prevention.</li>
          <li>
            Mobile crash reports and performance diagnostics, including app version, device and
            operating-system information, app activity and identifiers used for troubleshooting. The
            mobile app disables screenshot and screen-hierarchy attachments in crash reports.
          </li>
          <li>
            A device notification token if you allow iPhone notifications, associated with your
            account so we can deliver requested alerts.
          </li>
        </ul>

        <h2 className="mt-8 text-h3 font-bold text-navy">What we don&apos;t collect</h2>
        <ul className="ml-6 list-disc space-y-1 text-body-sm">
          <li>
            Continuous camera video. The live camera stream is processed on the facility computer
            and is not sent to ProcureMate&apos;s cloud; short image clips of a detected shelf
            action include the area you chose and nearby context around it. Manual photo scans
            upload only the still images you capture and submit.
          </li>
          <li>
            Facial recognition data. We do not use facial recognition or identify individuals. Local
            hand positions are used briefly to detect shelf actions.
          </li>
        </ul>

        <h2 className="mt-8 text-h3 font-bold text-navy">How we use your data</h2>
        <p className="text-body-sm">
          To provide the inventory tracking service: send user-submitted shelf images directly to
          Anthropic&apos;s Claude, send short network-camera clips through ProcureMate&apos;s cloud
          to Google Gemini to identify the product, store proposed changes in your dashboard for
          confidence-gated review, send the alerts you opt in to, and generate the reports you
          request. Only the still images you submit and those short clips leave your premises to be
          analyzed; continuous camera video never does.
        </p>
        <p className="text-body-sm">
          We also use submitted invoice files to extract and review purchasing records, messages and
          queries to answer your requests, account information to manage access, and diagnostics to
          investigate errors and improve reliability. Camera, photo-library and notification
          permissions control those device features; you can change them in your device settings.
          Captures queued while offline are stored on your device and uploaded when a connection
          returns.
        </p>

        <h2 className="mt-8 text-h3 font-bold text-navy">Camera clip retention</h2>
        <p className="text-body-sm">
          ProcureMate processes camera clip images in memory for recognition. Before-and-after
          review pictures are saved on the facility computer and stop being available after seven
          days, or sooner when the 400-event limit is reached. The camera runtime removes expired
          files when it starts, whenever it saves new review pictures, and (in ProcureMate Desktop
          1.1.62 and later) every hour while it runs. These local pictures are separate from
          uploaded shelf photos.
        </p>
        <p className="text-body-sm">
          Google separately retains API prompts, context and responses for up to 55 days for abuse
          monitoring and required legal or regulatory disclosures. Authorized Google personnel may
          review flagged content. This provider retention is separate from ProcureMate&apos;s
          handling of images. See{' '}
          <a
            href="https://ai.google.dev/gemini-api/docs/usage-policies"
            className="text-navy underline decoration-aqua decoration-2"
          >
            Google&apos;s abuse-monitoring policy
          </a>{' '}
          and{' '}
          <a
            href="https://ai.google.dev/gemini-api/terms"
            className="text-navy underline decoration-aqua decoration-2"
          >
            Gemini API terms
          </a>
          .
        </p>
        <h2 className="mt-8 text-h3 font-bold text-navy">Sharing</h2>
        <p className="text-body-sm">
          We share data only with the third-party processors required to run the product — Supabase
          (database + storage), Vercel (hosting), Google and Anthropic (computer vision and AI),
          Resend (email), Stripe (payments), Tavily (price research), Upstash (rate limiting), and
          PostHog and Sentry (product analytics and error monitoring). We never sell your data and
          never share it with advertisers.
        </p>
        <p className="text-body-sm">
          Earlier versions used Roboflow for manual shelf scans. We no longer send new scans to
          Roboflow. This change does not confirm deletion of images that may already have reached
          that provider; contact support for requests concerning earlier uploads.
        </p>

        <h2 className="mt-8 text-h3 font-bold text-navy">Your rights</h2>
        <p className="text-body-sm">
          To request deletion of your own account and associated personal data, visit{' '}
          <Link
            href="/account-deletion"
            className="text-navy underline decoration-aqua decoration-2"
          >
            account deletion
          </Link>
          . Your teammates&apos; accounts are separate and will not be deleted by your request.
        </p>
        <p className="text-body-sm">
          CSV/PDF reports let you export inventory and activity records. Contact support for
          requests concerning other personal data. Removing a teammate revokes their access, while
          their past actions remain in your audit trail so your records stay complete. To request
          deletion of your organization&apos;s data, email{' '}
          <a
            href="mailto:support@procuremateai.com"
            className="text-navy underline decoration-aqua decoration-2"
          >
            support@procuremateai.com
          </a>
          .
        </p>

        <h2 className="mt-8 text-h3 font-bold text-navy">Vertical-specific notes</h2>
        <p className="text-body-sm">
          Pharmacies and clinics: cameras must not be placed where PHI is visible. Shelters: supply
          room only — never sleeping or bathroom areas. Grocery and restaurants: post the included
          signage to comply with employee surveillance laws.
        </p>
        <p className="text-body-sm">
          Do not submit patient records or unnecessary personal information about residents,
          customers or employees in photos, invoices, notes or messages.
        </p>
      </div>
    </div>
  );
}
