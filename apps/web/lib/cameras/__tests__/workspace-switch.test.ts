import { describe, expect, it, vi } from 'vitest';
import type { CameraHelperStatus } from '@/lib/platform';
import {
  runWorkspaceSwitch,
  workspaceSwitchRefusalCopy,
  workspaceSwitchRefusalReason,
  WORKSPACE_SWITCH_REFUSAL_REASONS,
} from '../workspace-switch';

function status(over: Partial<CameraHelperStatus> = {}): CameraHelperStatus {
  return {
    phase: 'running',
    version: '0.3.19',
    paired: true,
    discoveredCameraCount: 0,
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
    restartCount: 0,
    updatedAt: '2026-10-21T12:00:00Z',
    ...over,
  };
}

describe('workspace switch refusal copy', () => {
  it('keeps the card’s words for every reason', () => {
    expect(
      WORKSPACE_SWITCH_REFUSAL_REASONS.map((reason) => workspaceSwitchRefusalCopy(reason)),
    ).toEqual([
      'Camera monitoring remains linked to this workspace because this computer still holds camera results ProcureMate hasn’t accepted yet. Check the workspace’s plan and connection, then try again. If results still cannot be sent, contact ProcureMate support.',
      'Camera monitoring could not pause safely, so this workspace remains linked. Restart ProcureMate Desktop and try again. If it still fails, contact ProcureMate support.',
      'Camera monitoring is not linked yet. Open Camera setup and link this computer before switching workspaces.',
      'ProcureMate could not safely switch workspaces. Restart ProcureMate Desktop and try again. If it still fails, contact ProcureMate support.',
    ]);
  });

  it('never says "this workspace" stays linked when the computer is linked elsewhere', () => {
    expect(workspaceSwitchRefusalCopy('pending_evidence', { linkedElsewhere: true })).toBe(
      'This computer is still linked to the other workspace because it holds camera results ProcureMate hasn’t accepted yet. Someone in that workspace can check its plan and connection. If the results still cannot be sent, contact ProcureMate support.',
    );
    // Results held for a lapsed plan never upload by themselves, so never say "wait".
    for (const linkedElsewhere of [true, false]) {
      expect(workspaceSwitchRefusalCopy('pending_evidence', { linkedElsewhere })).not.toMatch(
        /\bwait\b/i,
      );
    }
    expect(workspaceSwitchRefusalCopy('capture_wont_stop', { linkedElsewhere: true })).toContain(
      'this computer is still linked to the other workspace',
    );
  });

  it('reads the reason Desktop gives, else internal', () => {
    expect(
      workspaceSwitchRefusalReason(
        new Error('Error invoking: workspace_switch_refused:pending_evidence'),
      ),
    ).toBe('pending_evidence');
    expect(workspaceSwitchRefusalReason(new Error('boom'))).toBe('internal');
    expect(workspaceSwitchRefusalReason('nope')).toBe('internal');
  });
});

describe('runWorkspaceSwitch', () => {
  it('returns the new status when the switch succeeds', async () => {
    const next = status({ paired: false, relinkReason: 'workspace_switch' });
    const api = {
      switchCameraWorkspace: vi.fn().mockResolvedValue(next),
      getCameraStatus: vi.fn(),
    };
    await expect(runWorkspaceSwitch(api)).resolves.toEqual({ ok: true, status: next });
    expect(api.getCameraStatus).not.toHaveBeenCalled();
  });

  it('reports Cancel in Desktop’s confirmation as canceled, not as a switch', async () => {
    // Desktop answers its own Cancel with the unchanged, still-linked status.
    const unchanged = status({ paired: true, agentId: 'agent-1' });
    const api = {
      switchCameraWorkspace: vi.fn().mockResolvedValue(unchanged),
      getCameraStatus: vi.fn(),
    };
    await expect(runWorkspaceSwitch(api)).resolves.toEqual({
      ok: false,
      canceled: true,
      status: unchanged,
    });
  });

  it('treats a lost reply whose status reads switched as success', async () => {
    const switched = status({ paired: false, relinkReason: 'workspace_switch' });
    const api = {
      switchCameraWorkspace: vi.fn().mockRejectedValue(new Error('ipc closed')),
      getCameraStatus: vi.fn().mockResolvedValue(switched),
    };
    await expect(runWorkspaceSwitch(api)).resolves.toEqual({ ok: true, status: switched });
  });

  it('explains a refusal with the status it re-read', async () => {
    const current = status();
    const api = {
      switchCameraWorkspace: vi
        .fn()
        .mockRejectedValue(new Error('workspace_switch_refused:pending_evidence')),
      getCameraStatus: vi.fn().mockResolvedValue(current),
    };
    await expect(runWorkspaceSwitch(api, { linkedElsewhere: true })).resolves.toEqual({
      ok: false,
      status: current,
      message:
        'This computer is still linked to the other workspace because it holds camera results ProcureMate hasn’t accepted yet. Someone in that workspace can check its plan and connection. If the results still cannot be sent, contact ProcureMate support.',
    });
  });

  it('still explains the refusal when the re-read fails too', async () => {
    const api = {
      switchCameraWorkspace: vi
        .fn()
        .mockRejectedValue(new Error('workspace_switch_refused:internal')),
      getCameraStatus: vi.fn().mockRejectedValue(new Error('gone')),
    };
    const result = await runWorkspaceSwitch(api);
    expect(result).toMatchObject({ ok: false, status: null });
    expect(!result.ok && !result.canceled ? result.message : '').toContain(
      'could not safely switch workspaces',
    );
  });
});
