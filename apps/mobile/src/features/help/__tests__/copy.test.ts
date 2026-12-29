import { PRIVACY_URL } from '../../settings/settings-screen';
import {
  appVersionLabel,
  BUG_REPORT_EMAIL_URL,
  HOW_IT_WORKS_STEPS,
  PRIVACY_POLICY_URL,
  PRIVACY_POSTURE_BULLETS,
  SUPPORT_EMAIL_URL,
} from '../copy';

describe('privacy posture', () => {
  // Pinned word for word to the eight <li> bullets under "Privacy posture" on
  // apps/web/app/(app)/readme/page.tsx, as that page renders them. A change
  // here without a change there is a defect, not a new privacy policy.
  it('carries the web readme page’s eight bullets verbatim', () => {
    expect(PRIVACY_POSTURE_BULLETS).toEqual([
      "The network-camera monitor processes video on the facility computer. When it detects a shelf action, it may send short image clips of the selected area and nearby context through ProcureMate's cloud to Google Gemini to identify the product. Clips may include hands or people. Continuous video never leaves that machine.",
      'Clips and results travel over authenticated HTTPS to ProcureMate. Local review pictures stop being available after seven days, or sooner at the 400-event limit. Google may retain API prompts, context and responses for up to 55 days for abuse monitoring.',
      "Shelf photos you upload yourself (photo, batch, or mobile scans) are identified by Anthropic's Claude.",
      'No facial recognition.',
      'Camera results remain proposed inventory changes behind the review gate. Network-camera auto-apply is off by default.',
      "Security-camera credentials stay on-site in ProcureMate Desktop's operating system keychain.",
      'Postgres row-level security enforces strict tenant isolation on every query.',
      'Pause monitoring with one click. Revoke a teammate’s access immediately.',
    ]);
    expect(PRIVACY_POSTURE_BULLETS).toHaveLength(8);
  });

  it('links the same policy page Settings opens and the two support addresses the web page links', () => {
    expect(PRIVACY_POLICY_URL).toBe(PRIVACY_URL);
    expect(PRIVACY_POLICY_URL).toBe('https://www.procuremateai.com/privacy');
    expect(SUPPORT_EMAIL_URL).toBe('mailto:support@procuremateai.com');
    expect(BUG_REPORT_EMAIL_URL).toBe('mailto:support@procuremateai.com?subject=Bug%20report');
  });
});

describe('how it works', () => {
  it('is three steps: scan, review, buy or move', () => {
    expect(HOW_IT_WORKS_STEPS.map((step) => step.title)).toEqual([
      'Scan a shelf',
      'Review what changed',
      'Buy or move',
    ]);
    for (const step of HOW_IT_WORKS_STEPS) expect(step.detail.length).toBeGreaterThan(0);
  });
});

describe('appVersionLabel', () => {
  it('reads the version and the iOS build from the Expo config', () => {
    expect(appVersionLabel({ version: '1.4.0', ios: { buildNumber: '27' } })).toBe(
      'App version 1.4.0 (build 27)',
    );
  });

  it('falls back to the Android version code when there is no iOS build number', () => {
    expect(appVersionLabel({ version: '1.4.0', android: { versionCode: 27 } })).toBe(
      'App version 1.4.0 (build 27)',
    );
  });

  it('prefers the iOS build number when both platforms are configured', () => {
    expect(
      appVersionLabel({
        version: '1.4.0',
        ios: { buildNumber: '31' },
        android: { versionCode: 27 },
      }),
    ).toBe('App version 1.4.0 (build 31)');
  });

  it.each([
    ['no config at all', null],
    ['an undefined config', undefined],
    ['an empty config', {}],
    ['blank values', { version: '  ', ios: { buildNumber: '' } }],
  ])('never crashes on %s and says unknown', (_label, config) => {
    expect(appVersionLabel(config)).toBe('App version unknown (build unknown)');
  });

  it('says unknown for the missing half only', () => {
    expect(appVersionLabel({ version: '1.4.0' })).toBe('App version 1.4.0 (build unknown)');
    expect(appVersionLabel({ ios: { buildNumber: '27' } })).toBe('App version unknown (build 27)');
  });
});
