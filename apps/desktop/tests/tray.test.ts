import { describe, expect, it } from 'vitest';
import type { CameraHelperStatus } from '../src/contracts';
import { startupMenuPresentation, statusDetail, statusLabel } from '../src/tray';

function status(overrides: Partial<CameraHelperStatus> = {}): CameraHelperStatus {
  return {
    phase: 'running',
    version: '1.4.0',
    paired: true,
    discoveredCameraCount: 2,
    configuredCameraCount: 1,
    monitoringFault: null,
    cloudError: null,
    storageWarning: null,
    authenticationRequired: null,
    relinkReason: null,
    pairingCodeExpired: false,
    droppedResultsTotal: 0,
    droppedResultsSinceReport: 0,
    runtimeWarning: null,
    agentId: null,
    restartCount: 0,
    updatedAt: '2026-08-28T12:00:00.000Z',
    ...overrides,
  };
}

describe('desktop tray status', () => {
  it('explains missing models without hiding additional storage problems or repeating the fault', () => {
    const fault =
      'On-device recognition is unavailable: the verified pose model is not available yet.';
    expect(
      statusDetail(
        status({
          phase: 'degraded',
          runtimeWarning: fault,
          monitoringFault: fault,
          storageWarning: 'Camera results could not be saved.',
        }),
      ),
    ).toBe(`${fault}\n\nCamera results could not be saved.`);
  });

  it('gives a next action when the computer needs to be linked again', () => {
    expect(statusDetail(status({ paired: false, relinkReason: 'workspace_switch' }))).toContain(
      'Open Camera setup to link this computer again.',
    );
  });
  it('does not hide evidence loss or runtime warnings behind a healthy camera count', () => {
    expect(statusLabel(status({ storageWarning: 'Evidence storage failed.' }))).toBe(
      'Camera monitoring needs attention',
    );
    expect(statusLabel(status({ droppedResultsSinceReport: 2 }))).toBe(
      'Camera monitoring needs attention',
    );
    expect(statusLabel(status({ runtimeWarning: 'Watchdog exhausted.' }))).toBe(
      'Camera monitoring needs attention',
    );
  });

  it('distinguishes relinking and transient cloud recovery from healthy monitoring', () => {
    expect(statusLabel(status({ paired: false, relinkReason: 'workspace_switch' }))).toBe(
      'Camera monitoring needs to be linked',
    );
    expect(statusLabel(status({ cloudError: 'Temporary network failure.' }))).toBe(
      'Camera monitoring is reconnecting',
    );
    expect(statusLabel(status())).toBe('1 camera configured for monitoring');
  });
});

describe('desktop tray startup preference', () => {
  it('routes OS-blocked states to system settings', () => {
    expect(startupMenuPresentation({ enabled: false, status: 'needs_approval' })).toEqual({
      action: 'settings',
      checked: false,
      label: 'Allow start at login in system settings…',
    });
    expect(startupMenuPresentation({ enabled: false, status: 'disabled_by_os' }).action).toBe(
      'settings',
    );
  });

  it('routes mounted macOS apps to installation help', () => {
    expect(startupMenuPresentation({ enabled: false, status: 'unavailable_location' })).toEqual({
      action: 'location',
      checked: false,
      label: 'Move ProcureMate to Applications to start at login…',
    });
  });
});
