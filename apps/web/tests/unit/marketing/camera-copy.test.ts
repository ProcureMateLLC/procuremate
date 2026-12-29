import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const sources = [
  '../../../components/home-redesign/hero.tsx',
  '../../../components/home-redesign/story.tsx',
  '../../../components/home-redesign/bento-camera.tsx',
  '../../../components/home-redesign/bento-ledger.tsx',
  '../../../components/home-redesign/bento.tsx',
  '../../../components/home-redesign/timeline.tsx',
  '../../../components/home-redesign/pricing.tsx',
  '../../../components/home-redesign/faq.tsx',
  '../../../components/home-redesign/footer.tsx',
  '../../../components/home-redesign/final-cta.tsx',
  '../../../components/marketing/site-footer.tsx',
  '../../../app/pricing/page.tsx',
].map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'));

const faq = readFileSync(
  fileURLToPath(new URL('../../../components/home-redesign/faq.tsx', import.meta.url)),
  'utf8',
);

describe('public camera copy', () => {
  it('matches the shipped camera paths and required monitoring-area setup', () => {
    const copy = sources.join('\n');

    expect(copy).not.toMatch(/Bluetooth camera/i);
    expect(copy).not.toMatch(/no zones to draw/i);
    expect(copy).not.toMatch(/camera covers the whole room/i);
    expect(copy).not.toMatch(/every item that moves is logged automatically/i);
    expect(copy).not.toMatch(/counts that update themselves/i);
    expect(copy).not.toMatch(/every pull, every restock, every delivery/i);
    expect(copy).not.toMatch(/after-hours movement|unusual activity/i);
    expect(copy).not.toMatch(/we do the rest[\s\S]*automatically/i);
    expect(copy).not.toMatch(/let the room count[\s\S]*itself/i);
    expect(copy).not.toMatch(/let ProcureMate handle the rest/i);
    expect(copy).not.toMatch(/real-time accuracy/i);
    expect(copy).toMatch(/ONVIF\/RTSP/i);
    expect(copy).toMatch(/shelf area/i);
  });

  it('describes cloud-assisted network-camera recognition and reviewed results', () => {
    const copy = sources.join('\n');

    expect(copy).toMatch(/continuous video stays on that computer/i);
    expect(copy).toMatch(/short image clips/i);
    expect(copy).toMatch(/Cloud-assisted vision/);
    expect(copy).toMatch(/confirmed shelf change/i);
    expect(copy).toMatch(/review/i);
  });

  it('states the clip-egress and review contract without reviving the old promises', () => {
    const copy = sources.join('\n').replace(/\s+/g, ' ');

    expect(faq).toContain('{CAMERA_CLIP_ANALYSIS_DETAIL}');
    expect(copy).not.toMatch(/cloud AI\s+to identify/i);
    expect(copy).not.toMatch(/masked before-and-after/i);
    expect(copy).not.toMatch(/hosted Roboflow/i);
    expect(copy).not.toMatch(/crops travel/i);
    expect(copy).not.toMatch(/camera imagery never\s+leaves/i);
    expect(copy).not.toMatch(/cannot upload camera images/i);
    expect(copy).not.toMatch(/text-only/i);
    expect(copy).not.toMatch(/On-device vision/);
    expect(copy).toMatch(/continuous video never leaves the facility computer/i);
    expect(copy).toMatch(/authenticated HTTPS/i);
    expect(copy).toMatch(/manual shelf-photo scans are separate/i);
    // Browser-webcam capture was retired; network cameras through ProcureMate
    // Desktop are the one camera path the public pages may offer.
    expect(copy).not.toMatch(/webcam/i);
    expect(copy).toMatch(/still images a\s+user chooses to submit/i);
    expect(copy).toMatch(/confidence and review gates/i);
    expect(copy).toMatch(/auto-apply\s+is off by\s+default/i);
  });
});
