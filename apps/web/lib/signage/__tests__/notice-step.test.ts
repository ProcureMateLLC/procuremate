import { describe, expect, it } from 'vitest';
import {
  cameraSettingsInJourney,
  decideMonitoringNoticeStep,
  noticeAsksToAcknowledge,
} from '../notice-step';

describe('cameraSettingsInJourney (PM-641)', () => {
  const none = { configuredCameras: 0, linkedHelpers: 0, canStartSetup: false };

  it('is out of the journey with no camera, no linked Helper and no way to start setup', () => {
    expect(cameraSettingsInJourney(none)).toBe(false);
  });

  it('is in the journey once a camera is past setup', () => {
    expect(cameraSettingsInJourney({ ...none, configuredCameras: 1 })).toBe(true);
  });

  it('is in the journey once a Helper or Desktop is linked, before any camera is set up', () => {
    // Desktop's own "Camera setup" button goes straight to the Helper and back
    // through the automatic legs, so this page is where the notice must wait.
    expect(cameraSettingsInJourney({ ...none, linkedHelpers: 1 })).toBe(true);
  });

  it('is in the journey for a person who can start camera setup from this page', () => {
    expect(cameraSettingsInJourney({ ...none, canStartSetup: true })).toBe(true);
  });
});

describe('decideMonitoringNoticeStep (PM-641)', () => {
  const journey = { cameraJourney: true, canAcknowledge: true };

  it('shows nothing outside the camera journey, whatever was acknowledged', () => {
    for (const acknowledged of [false, true]) {
      for (const current of [false, true]) {
        for (const canAcknowledge of [false, true]) {
          expect(
            decideMonitoringNoticeStep({
              cameraJourney: false,
              acknowledged,
              current: acknowledged && current,
              canAcknowledge,
            }),
          ).toBe('hidden');
        }
      }
    }
  });

  it('asks an owner or manager to acknowledge once the camera journey starts', () => {
    expect(decideMonitoringNoticeStep({ ...journey, acknowledged: false, current: false })).toBe(
      'acknowledge',
    );
  });

  it('asks an owner or manager again when the workspace acknowledged an older notice', () => {
    expect(decideMonitoringNoticeStep({ ...journey, acknowledged: true, current: false })).toBe(
      'reacknowledge',
    );
  });

  it('keeps the notice re-printable once the current notice is acknowledged', () => {
    expect(decideMonitoringNoticeStep({ ...journey, acknowledged: true, current: true })).toBe(
      'reprint',
    );
  });

  it('never asks staff to make the posting promise, on any notice, but lets them print it', () => {
    for (const [acknowledged, current] of [
      [false, false],
      [true, false],
      [true, true],
    ] as const) {
      expect(
        decideMonitoringNoticeStep({
          cameraJourney: true,
          acknowledged,
          current,
          canAcknowledge: false,
        }),
      ).toBe('reprint');
    }
  });
});

describe('noticeAsksToAcknowledge (PM-641)', () => {
  it('is true for the first promise and for a changed notice only', () => {
    expect(noticeAsksToAcknowledge('acknowledge')).toBe(true);
    expect(noticeAsksToAcknowledge('reacknowledge')).toBe(true);
    expect(noticeAsksToAcknowledge('reprint')).toBe(false);
    expect(noticeAsksToAcknowledge('hidden')).toBe(false);
    expect(noticeAsksToAcknowledge(undefined)).toBe(false);
  });
});
