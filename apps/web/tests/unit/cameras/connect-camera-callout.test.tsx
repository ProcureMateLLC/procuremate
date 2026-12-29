import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { ConnectCameraCallout } from '@/components/camera/connect-camera-callout';
import { CAMERA_PRIVACY_HEADING } from '@/lib/camera/camera-privacy-copy';
import type { CameraOffer, OnboardingReading } from '@/lib/camera/setup-access';

afterEach(cleanup);

// The callout renders onboarding's server-resolved camera offer (PM-640).
function renderCallout(offer: CameraOffer, trialOnly = true, reading: OnboardingReading = 'on') {
  return render(<ConnectCameraCallout offer={offer} trialOnly={trialOnly} reading={reading} />);
}

/** The Reading item's full text, label included. */
function readingLine() {
  return screen.getByText('Reading:', { selector: 'li strong' }).closest('li')?.textContent;
}

describe('<ConnectCameraCallout>', () => {
  it.each([
    [
      'on',
      'Reading: not yet checked on your shelf. The Cameras page shows whether ProcureMate is reading it.',
    ],
    [
      'workspace_not_authorized',
      'Reading: off until ProcureMate switches it on, after your facility approves sending camera clips to Google Gemini. Until then the camera shows live video only and nothing reaches Review changes.',
    ],
    [
      'not_configured',
      'Reading: not available yet. The camera shows live video only and nothing reaches Review changes.',
    ],
  ] as const)('says whether a %s workspace’s camera would be read', (reading, line) => {
    renderCallout('connect', true, reading);
    expect(readingLine()).toBe(line);
  });

  it('sends a person who can set up a camera to setup and ProcureMate Desktop', () => {
    renderCallout('connect');
    expect(screen.getByRole('link', { name: 'Connect your first camera' })).toHaveAttribute(
      'href',
      '/camera/connect',
    );
    expect(screen.getByRole('link', { name: /get procuremate desktop/i })).toHaveAttribute(
      'href',
      '/desktop',
    );
    expect(screen.queryByRole('link', { name: /download.*helper/i })).not.toBeInTheDocument();
    expect(screen.getByText(/shelf area you select/i)).toBeVisible();
    expect(screen.getByText(/proposed inventory updates for review/i)).toBeVisible();
    expect(
      screen.getByText(
        (_content, element) =>
          element?.tagName === 'P' &&
          element.textContent?.includes(CAMERA_PRIVACY_HEADING) === true,
      ),
    ).toBeVisible();
  });

  it.each(['ask_support', 'desktop_pending', 'desktop_unknown'] as const)(
    'gives %s a real next step and no device-camera fallback',
    (offer) => {
      // Browser capture was retired, so there is no device-camera fallback.
      renderCallout(offer);
      expect(screen.queryByRole('link', { name: /camera setup|connect/i })).toBeNull();
      expect(screen.getByRole('link', { name: 'Email ProcureMate' })).toHaveAttribute(
        'href',
        expect.stringMatching(/^mailto:support@procuremateai\.com/),
      );
      expect(screen.queryByText(/webcam|laptop|tablet|this device/i)).toBeNull();
      expect(screen.queryByText(/experimental/i)).toBeNull();
    },
  );

  it('uses shared semantic primitives so it is styled outside the app layout', () => {
    const { container } = renderCallout('connect');
    expect(container.querySelector('.bg-card')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Connect your first camera' })).toHaveClass('bg-aqua');
    // No element carries a hardcoded colour literal in a style attribute.
    for (const el of container.querySelectorAll('[style]')) {
      expect(el.getAttribute('style')).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    }
  });
});
