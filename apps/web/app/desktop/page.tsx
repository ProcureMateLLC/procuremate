import Link from 'next/link';
import { Apple, Check, Monitor, RefreshCw, ShieldCheck } from 'lucide-react';
import { Header } from '@/components/home-redesign/header';
import { Footer } from '@/components/home-redesign/footer';
import { HomeShell } from '@/components/home-redesign/home-shell';
import { DESKTOP_RELEASES_PAGE, loadDesktopRelease } from '@/lib/desktop-release';
import { CAMERA_PRIVACY_DETAIL, CAMERA_PRIVACY_HEADING } from '@/lib/camera/camera-privacy-copy';

export const metadata = {
  title: 'ProcureMate Desktop — Camera monitoring built in',
  description:
    'Download ProcureMate for Windows and macOS. Inventory, purchasing, and on-site camera monitoring together in one desktop app.',
};

const included = [
  'Your dashboard, inventory, Buy, Move, reports, and settings in one app',
  'Find cameras, see their live view, and choose the shelf area to watch',
  'Background update downloads for the app and camera runtime, with a prompt to restart',
  'Tray operation and start-at-login, so monitoring starts with the computer and recovers from brief faults on its own',
];

const desktopAccessRequest =
  'mailto:hello@procuremateai.com?subject=ProcureMate%20Desktop%20access';

interface DesktopPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function DesktopPage({ searchParams }: DesktopPageProps) {
  const params = await searchParams;
  const showLegacyMacReinstall = params?.['legacy-mac'] === '1';
  // The legacy Mac escape hatch is checked immediately before a release is
  // published. Never let that pre-publish response cache a missing installer
  // during the migration window.
  const releaseState = await loadDesktopRelease({ fresh: showLegacyMacReinstall });
  const release = releaseState.status === 'available' ? releaseState.release : null;
  const releaseUnavailable = releaseState.status === 'unavailable';

  return (
    <HomeShell>
      <Header />
      <main className="dl-page">
        <section className="dl-hero">
          <div className="dl-hero-inner">
            <p className="sec-eye mono">
              <span className="dot" aria-hidden="true" />
              ProcureMate Desktop
            </p>
            <h1 className="dl-h1">
              The whole supply room.
              <br />
              <span className="serif">One app.</span>
            </h1>
            <p className="dl-sub">
              Download ProcureMate on your facility computer, then sign in or create your account in
              the app. Camera monitoring is built in — no separate helper to install, update, or
              remember to open.
            </p>
            {release ? (
              <p className="dl-meta">
                <span className="dl-meta-item">
                  <ShieldCheck aria-hidden="true" /> Signed installers
                </span>
                <span className="dl-meta-item">
                  <RefreshCw aria-hidden="true" /> Updates download in the background
                </span>
              </p>
            ) : releaseUnavailable ? (
              <p className="dl-meta">
                <span className="dl-meta-item">
                  <ShieldCheck aria-hidden="true" /> Release status temporarily unavailable
                </span>
                <span className="dl-meta-item">
                  <RefreshCw aria-hidden="true" /> Try again shortly
                </span>
              </p>
            ) : (
              <p className="dl-meta">
                <span className="dl-meta-item">
                  <ShieldCheck aria-hidden="true" /> Public desktop release not yet available
                </span>
                <span className="dl-meta-item">
                  <RefreshCw aria-hidden="true" /> Automatic updates built in
                </span>
              </p>
            )}
          </div>
        </section>

        <section className="dl-cards-section" aria-labelledby="desktop-downloads-title">
          <h2 id="desktop-downloads-title" className="sr-only">
            Download ProcureMate Desktop
          </h2>
          {showLegacyMacReinstall ? (
            <div className="dl-mac-reinstall" id="mac-v1-reinstall" role="status">
              <h2>Updating ProcureMate 1.0.0 on a Mac</h2>
              <p>
                The original public Mac app was unsigned, so Apple will not let it update itself
                into the first signed release. This is a one-time manual reinstall.
              </p>
              <ol>
                <li>Quit ProcureMate from its tray menu.</li>
                <li>
                  Download the Apple silicon or Intel installer below once the signed installer
                  buttons appear.
                </li>
                <li>
                  Open the DMG, drag ProcureMate into Applications, and choose{' '}
                  <strong>Replace</strong>.
                </li>
                <li>Open ProcureMate from Applications.</li>
                <li>
                  Sign in, open Camera setup, and pair this Mac and reconnect each camera if
                  ProcureMate asks you to.
                </li>
              </ol>
              <p>
                Your organization&apos;s inventory and camera history in ProcureMate stay intact.
                Version 1.0.0 used a different camera runtime, so its local camera connections
                cannot be assumed to carry into the new embedded Helper. Future signed releases
                update automatically.
              </p>
            </div>
          ) : null}
          {showLegacyMacReinstall && releaseState.status === 'unpublished' ? (
            <p className="dl-release-note" role="status">
              <strong>The signed Mac replacement is being published.</strong> Keep ProcureMate
              closed and refresh this page shortly. Do not reinstall version 1.0.0.
            </p>
          ) : releaseUnavailable ? (
            <p className="dl-release-note" role="status">
              <strong>Desktop downloads are temporarily unavailable.</strong>{' '}
              {showLegacyMacReinstall
                ? 'ProcureMate could not verify the signed replacement, so keep version 1.0.0 closed and refresh this page shortly.'
                : 'We could not check the latest installer. Refresh this page or view the published releases below.'}
            </p>
          ) : !release ? (
            <p className="dl-release-note" role="status">
              <strong>Desktop installers are not publicly available yet.</strong> Request desktop
              access and we will help you choose the right facility computer.
            </p>
          ) : null}
          {releaseUnavailable && !showLegacyMacReinstall ? (
            <p className="dl-archive">
              <a href={DESKTOP_RELEASES_PAGE} target="_blank" rel="noreferrer">
                View verified desktop releases
              </a>
            </p>
          ) : null}
          <div className="dl-cards">
            <article className="dl-card is-recommended">
              <span className="dl-card-flag">Recommended for most facility computers</span>
              <Monitor className="dl-card-glyph" aria-hidden="true" />
              <h2 className="dl-card-label">Windows</h2>
              <p className="dl-card-sublabel">Windows 10 or 11 · Intel or AMD 64-bit (x64)</p>
              <div className="dl-card-actions">
                {release ? (
                  <a href={release.downloads.windowsX64} className="btn btn-primary dl-card-btn">
                    Download for Windows <span className="arr">↓</span>
                  </a>
                ) : showLegacyMacReinstall ? (
                  <span className="btn btn-ghost dl-card-btn" aria-disabled="true">
                    Desktop release publishing
                  </span>
                ) : releaseUnavailable ? (
                  <a
                    href={DESKTOP_RELEASES_PAGE}
                    className="btn btn-primary dl-card-btn"
                    target="_blank"
                    rel="noreferrer"
                  >
                    View verified releases <span className="arr">→</span>
                  </a>
                ) : (
                  <a href={desktopAccessRequest} className="btn btn-primary dl-card-btn">
                    Request desktop access <span className="arr">→</span>
                  </a>
                )}
              </div>
              <p className="dl-card-meta mono">
                {release
                  ? `SIGNED .EXE · VERSION ${release.version}`
                  : releaseUnavailable
                    ? 'DOWNLOAD VERIFICATION TEMPORARILY UNAVAILABLE'
                    : 'PUBLIC WINDOWS RELEASE NOT YET AVAILABLE'}
              </p>
            </article>

            <article className="dl-card" id="mac-downloads">
              <Apple className="dl-card-glyph" aria-hidden="true" />
              <h2 className="dl-card-label">macOS</h2>
              <p className="dl-card-sublabel">macOS · Apple silicon and Intel</p>
              <div className="dl-card-actions">
                {release ? (
                  <>
                    <a
                      href={release.downloads.macosArm64}
                      className="btn btn-primary dl-card-btn"
                      aria-label="Download for Apple silicon"
                    >
                      Apple silicon <span className="arr">↓</span>
                    </a>
                    <a href={release.downloads.macosX64} className="btn btn-ghost dl-card-btn">
                      Intel Mac
                    </a>
                  </>
                ) : showLegacyMacReinstall ? (
                  <span className="btn btn-ghost dl-card-btn" aria-disabled="true">
                    Refresh for signed Mac installer
                  </span>
                ) : releaseUnavailable ? (
                  <a
                    href={DESKTOP_RELEASES_PAGE}
                    className="btn btn-primary dl-card-btn"
                    target="_blank"
                    rel="noreferrer"
                  >
                    View verified releases <span className="arr">→</span>
                  </a>
                ) : (
                  <a href={desktopAccessRequest} className="btn btn-primary dl-card-btn">
                    Request desktop access <span className="arr">→</span>
                  </a>
                )}
              </div>
              <p className="dl-card-meta mono">
                {release
                  ? `SIGNED + NOTARIZED .DMG · VERSION ${release.version}`
                  : releaseUnavailable
                    ? 'DOWNLOAD VERIFICATION TEMPORARILY UNAVAILABLE'
                    : 'PUBLIC MAC RELEASE NOT YET AVAILABLE'}
              </p>
            </article>
          </div>
          {release && !showLegacyMacReinstall ? (
            <div className="dl-install-help">
              <details>
                <summary>Installing on Windows</summary>
                <ol>
                  <li>Open the downloaded EXE and follow the installer.</li>
                  <li>Open ProcureMate from your desktop or Start menu and sign in.</li>
                  <li>Open Camera setup to connect the cameras at this location.</li>
                </ol>
              </details>
              <details>
                <summary>Installing on a Mac</summary>
                <ol>
                  <li>
                    Open the Apple menu → About This Mac. If it shows a <strong>Chip</strong>,
                    choose <strong>Apple silicon</strong>. If it shows an Intel{' '}
                    <strong>Processor</strong>, choose <strong>Intel Mac</strong>.
                  </li>
                  <li>Open the downloaded DMG and drag ProcureMate to Applications.</li>
                  <li>
                    Open ProcureMate from Applications, sign in, and allow Local Network access when
                    macOS asks so the app can find your cameras.
                  </li>
                </ol>
              </details>
            </div>
          ) : null}
          {!showLegacyMacReinstall ? (
            <>
              {release ? (
                <p className="dl-release-note">
                  When an update is ready, choose <strong>Update now and restart</strong>. The app
                  installs the update and reopens. You can choose <strong>Later</strong> to keep
                  working.
                </p>
              ) : null}
              <p className="dl-browser-link">
                Already installed?{' '}
                <a href="procuremate://open?path=/dashboard">Open ProcureMate →</a>
              </p>
              <p className="dl-archive">
                <Link href="/desktop?legacy-mac=1#mac-v1-reinstall">
                  Upgrading from Mac version 1.0.0? Read the one-time reinstall steps →
                </Link>
              </p>
            </>
          ) : null}
          {release ? (
            <p className="dl-archive">
              Need release notes or an older installer?{' '}
              <a href={DESKTOP_RELEASES_PAGE} target="_blank" rel="noreferrer">
                View all desktop releases
              </a>
            </p>
          ) : null}
        </section>

        <section className="dl-info" aria-labelledby="desktop-included-title">
          <div className="dl-info-inner">
            <p className="sec-eye mono">— Everything stays together</p>
            <h2 id="desktop-included-title" className="sec-h">
              Built for the computer that
              <br />
              <span className="serif">stays with the room.</span>
            </h2>
            <div className="dl-included">
              {included.map((item) => (
                <p key={item}>
                  <Check aria-hidden="true" />
                  <span>{item}</span>
                </p>
              ))}
            </div>
            <div className="dl-info-grid">
              <div className="dl-info-block">
                <h3>1. Install and sign in</h3>
                <p>
                  Open the app and create your account, or sign in with your existing ProcureMate
                  account. Your team’s rooms, inventory, and camera setup stay together.
                </p>
              </div>
              <div className="dl-info-block">
                <h3>2. Connect the room</h3>
                <p>
                  Open Camera setup, identify each camera from its live view, assign its room, and
                  choose the shelf area ProcureMate should watch.
                </p>
              </div>
              <div className="dl-info-block">
                <h3>3. Leave it running</h3>
                <p>
                  Close the window when you are done. ProcureMate stays in the tray and keeps
                  monitoring in the background. Keep this computer powered on and awake.
                </p>
              </div>
              <div className="dl-info-block">
                <h3>Privacy remains explicit</h3>
                <p>
                  {CAMERA_PRIVACY_HEADING}. {CAMERA_PRIVACY_DETAIL}
                </p>
                <p>
                  Clips and the resulting shelf-change result travel over authenticated HTTPS.
                  Results are proposed inventory changes and stay behind the confidence and review
                  gates; auto-apply is off by default. Manual shelf-photo scans are separate: only
                  still images a user chooses to submit can be sent to cloud vision providers.
                </p>
                <Link href="/privacy" className="dl-info-link">
                  Read the privacy policy →
                </Link>
              </div>
            </div>
          </div>
        </section>
      </main>
      <Footer />
    </HomeShell>
  );
}
