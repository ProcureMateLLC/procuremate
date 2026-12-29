import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CAMERA_CLIP_ANALYSIS_DETAIL,
  CAMERA_LIVE_VIEW_DETAIL,
  CAMERA_PRIVACY_DETAIL,
} from '@/lib/camera/camera-privacy-copy';

function readSource(path: string) {
  return readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
}

const login = readSource('../../../app/login/page.tsx');
const readme = readSource('../../../app/(app)/readme/page.tsx');
const onboarding = readSource('../../../components/onboarding/shell.tsx');
const locationOnboarding = readSource('../../../components/onboarding/location-onboarding.tsx');
const signup = readSource('../../../app/signup/page.tsx');
const reviewQueue = readSource('../../../components/inventory/agent-detections-panel.tsx');
const connectCallout = readSource('../../../components/camera/connect-camera-callout.tsx');
const watchPanel = readSource('../../../app/(app)/camera/_components/watch-panel.tsx');
const helperStatusCard = readSource('../../../app/(app)/camera/_components/helper-status-card.tsx');
// The card's words — every state and every override — live here, shared with the handheld.
const helperCopy = readSource('../../../lib/cameras/helper-copy.ts');
const desktop = readSource('../../../app/desktop/page.tsx');
const faq = readSource('../../../components/home-redesign/faq.tsx');
const setupJourney = readSource('../../../app/(app)/camera/_components/setup-journey-card.tsx');
const revokeRuntime = readSource('../../../app/(app)/camera/_components/revoke-helper-button.tsx');
const connectWizard = readSource(
  '../../../app/(app)/camera/connect/_components/camera-connect-wizard.tsx',
);
const privacy = readSource('../../../app/privacy/page.tsx');
const security = readSource('../../../app/security/page.tsx');
const pricing = readSource('../../../app/pricing/page.tsx');
const cameraHub = readSource('../../../lib/cameras/camera-hub.ts');

describe('user-facing camera path copy', () => {
  it('discloses who can see the Desktop live view without changing the clip consent', () => {
    expect(CAMERA_LIVE_VIEW_DETAIL).toMatch(/Anyone signed in to ProcureMate Desktop/);
    expect(CAMERA_PRIVACY_DETAIL).toContain(CAMERA_LIVE_VIEW_DETAIL);
    expect(CAMERA_CLIP_ANALYSIS_DETAIL).not.toContain(CAMERA_LIVE_VIEW_DETAIL);
    expect(security).toContain('${CAMERA_LIVE_VIEW_DETAIL}');
  });

  it('routes every remaining camera privacy sentence through the shared copy', () => {
    expect(desktop).toContain('{CAMERA_PRIVACY_HEADING}');
    expect(desktop).toContain('{CAMERA_PRIVACY_DETAIL}');
    expect(faq).toContain('{CAMERA_CLIP_ANALYSIS_DETAIL}');
    expect(readme).toContain('${CAMERA_CLIP_ANALYSIS_DETAIL}');
    expect(helperCopy).toContain('${CAMERA_PRIVACY_HEADING}');
    expect(connectCallout).toContain('DESKTOP_RUNTIME_SUMMARY');
    for (const source of [desktop, faq, readme, helperCopy, connectCallout]) {
      expect(source).not.toMatch(/cloud AI\s+to identify/i);
      expect(source).not.toMatch(/watches only the/i);
    }
  });

  it('does not promise exhaustive or automatic camera counting', () => {
    const copy = [login, readme, onboarding, locationOnboarding, signup, reviewQueue].join('\n');

    expect(copy).not.toMatch(/watch every item move/i);
    expect(copy).not.toMatch(/motion triggers a snapshot/i);
    expect(copy).not.toMatch(/Claude reads the change/i);
    expect(copy).not.toMatch(/counts adjust automatically/i);
    expect(copy).not.toMatch(/snapshots auto-delete after 30 days/i);
    expect(copy).not.toMatch(/automatic inventory tracking/i);
    expect(copy).not.toMatch(/tracks stock automatically/i);
    expect(copy).not.toMatch(/clear changes happen automatically/i);
  });

  it('describes embedded network-camera monitoring as the one camera path', () => {
    // Browser-webcam capture was retired: the help page must not offer it, and
    // "Add a camera" goes to the one setup page every other entry point uses.
    expect(readme).not.toMatch(/webcam/i);
    expect(readme).toMatch(/href: '\/camera\/connect'/);
    expect(readme).toMatch(/ONVIF\/RTSP/i);
    expect(readme).toMatch(/selected shelf area/i);
    // 2026-09-24: the runtime may send short clips for cloud identification.
    // The withdrawn "imagery never leaves" promise must not come back, and
    // neither may the old crop-egress description.
    expect(readme).toMatch(/short image clips/i);
    expect(readme).toMatch(/continuous video never leaves that machine/i);
    expect(readme).not.toMatch(/camera imagery never leaves/i);
    expect(readme).not.toMatch(/outbound traffic is text[- ]only/i);
    expect(readme).not.toMatch(/masked before-and-after crops/i);
    expect(readme).not.toMatch(/hosted Roboflow\s+Workflow B once per crop/i);
    expect(readme).toMatch(/review gate/i);
  });

  it('uses accurate supporting copy on login and onboarding', () => {
    expect(login).toMatch(/confirmed shelf changes/i);
    expect(login).toMatch(/reviewable inventory updates/i);
    expect(onboarding).toMatch(/Privacy and data handling/i);
    expect(onboarding).not.toMatch(/SOC 2 controls in place/i);
  });

  it('makes ProcureMate Desktop the new network-camera installation path', () => {
    expect(connectCallout).toMatch(/Get ProcureMate Desktop/);
    expect(connectCallout).toMatch(/href="\/desktop"/);
    expect(connectCallout).not.toMatch(/href="\/camera\/download"/);
    expect(cameraHub).toMatch(/label: 'Get ProcureMate Desktop', href: '\/desktop'/);
    expect(connectWizard).toMatch(/New installations use ProcureMate Desktop/);
  });

  it('sends standalone Helpers to Desktop instead of the retired download', () => {
    for (const source of [helperStatusCard, connectWizard]) {
      expect(source).not.toMatch(/migration update/i);
      expect(source).not.toContain('/camera/download');
    }
    expect(connectWizard).toMatch(/legacy Camera Helper/i);
    expect(connectWizard).toMatch(/Move to ProcureMate Desktop/);
    expect(connectWizard).toContain(
      'Install ProcureMate Desktop on this computer (it replaces the Helper)',
    );
  });

  it('does not claim that camera monitoring updates counts on its own', () => {
    const copy = [connectCallout, watchPanel, helperStatusCard, helperCopy, setupJourney].join(
      '\n',
    );

    expect(copy).not.toMatch(/tracks stock automatically/i);
    expect(copy).not.toMatch(/keeps? (?:its )?counts current/i);
    expect(copy).not.toMatch(/counts are staying current/i);
    expect(copy).not.toMatch(/counts current on their own/i);
    expect(copy).toMatch(/selected shelf area|shelf area you select/i);
    expect(copy).toMatch(/proposed inventory updates for review/i);
  });

  it('uses generic runtime language for shared cloud status and recovery', () => {
    expect(watchPanel).toMatch(/camera runtime has stopped reporting/i);
    expect(helperCopy).toMatch(/Camera runtime is online/i);
    expect(helperCopy).toMatch(/camera runtimes are online/i);
    expect(revokeRuntime).toMatch(/Disconnect this camera runtime/i);
    expect(revokeRuntime).not.toMatch(/Stop trusting this Camera Helper/i);
  });

  it('keeps the embedded network-camera privacy description exact', () => {
    expect(privacy).toMatch(/Last updated: October 22, 2026/);
    // The label-text day count comes from the env default, never a literal,
    // and only the transcript is cleared, not the product the reading named.
    expect(privacy).toMatch(/\{CAMERA_LABEL_TEXT_RETENTION_DEFAULT_DAYS\}\s+days/);
    expect(privacy).not.toMatch(/cleared\s+\d+\s+days/);
    expect(privacy).toMatch(/full\s+label\s+transcript/);
    expect(privacy).toMatch(/product\s+it\s+identified\s+stays\s+with\s+your\s+inventory/);
    // Since Desktop 1.1.62 the runtime also prunes expired review pictures hourly.
    expect(privacy).toMatch(/every\s+hour\s+while\s+it\s+runs/);
    expect(privacy).toMatch(/short image clips/i);
    expect(privacy).not.toMatch(/retained no longer than uploaded shelf photos/i);
    expect(privacy).toMatch(/operating-system keychain/i);
    expect(privacy).not.toMatch(/camera imagery never leaves/i);
    expect(privacy).not.toMatch(/uploads no images at all/i);
    // Browser-webcam capture was retired, but snapshots taken before then are
    // still stored until the retention cron deletes them, so the policy keeps
    // disclosing them instead of dropping the line.
    expect(privacy).not.toMatch(/guided webcam/i);
    // Phone-as-camera snapshots went through the same route into the same bucket.
    expect(privacy).toMatch(/webcam\s+or\s+a\s+phone\s+used\s+as\s+a\s+camera/i);
    expect(privacy).toMatch(/discontinued\s+browser\s+camera\s+capture/i);
    expect(privacy).toMatch(/no\s+longer\s+accept\s+new\s+ones/i);
    expect(privacy).toMatch(/deleted\s+on\s+the\s+same\s+30-day\s+default\s+retention\s+schedule/i);
  });

  it('discloses the surrounding context and Google on every shared clip description', () => {
    expect(CAMERA_CLIP_ANALYSIS_DETAIL).toMatch(/nearby context around the shelf/);
    expect(CAMERA_CLIP_ANALYSIS_DETAIL).toMatch(/Google Gemini/);
    expect(CAMERA_CLIP_ANALYSIS_DETAIL).toMatch(/include hands or people/);
    expect(CAMERA_PRIVACY_DETAIL).toContain(CAMERA_CLIP_ANALYSIS_DETAIL);
    expect(CAMERA_PRIVACY_DETAIL).toMatch(/Continuous video is not sent to ProcureMate’s cloud/);
    expect(CAMERA_PRIVACY_DETAIL).toMatch(/phone over the facility network/);
    expect(privacy).toContain('{CAMERA_PRIVACY_DETAIL}');
    expect(security).toContain('${CAMERA_CLIP_ANALYSIS_DETAIL}');
    expect(pricing).toContain('${CAMERA_CLIP_ANALYSIS_DETAIL}');
    expect([privacy, security, pricing].join('\n')).not.toMatch(/from the area you chose/);
  });

  it('separates local review pictures from Google abuse-monitoring retention', () => {
    expect(privacy).toMatch(/facility computer and stop being available after seven\s+days/);
    expect(privacy).toMatch(/400-event limit/);
    expect(privacy).toMatch(
      /removes expired\s+files when it starts, whenever it saves new review pictures/,
    );
    expect(privacy).not.toMatch(/runtime next starts or saves new review pictures/);
    expect(privacy).toMatch(
      /Google separately retains API prompts, context and responses for up to 55 days/,
    );
    expect(privacy).toContain('https://ai.google.dev/gemini-api/docs/usage-policies');
    expect(privacy).toMatch(/Google and Anthropic/);
    expect(privacy).toMatch(/We no longer send new scans to\s+Roboflow/);
    expect(privacy).toMatch(/does not confirm deletion of images/);
  });
});
