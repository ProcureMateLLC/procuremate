import { describe, expect, it, vi } from 'vitest';
import { CAMERA_PRIVACY_HEADING } from '@/lib/camera/camera-privacy-copy';
import type { CameraHubModel, HelperState } from '../camera-hub';
import {
  HELPER_STATE_COPY,
  HELPER_STATE_TONE,
  helperNeedsUpdateBeforePairing,
  resolveHelperCopy,
  RUNTIME_UPDATE_STEPS,
  type HelperCopyInput,
} from '../helper-copy';

// Every state the hub can report, spelled out so a new HelperState that
// forgets its copy fails here before it renders as "undefined" anywhere.
const EVERY_STATE: readonly HelperState[] = [
  'not_installed',
  'online',
  'offline',
  'update_required',
  'revoked',
];

function helper(overrides: Partial<CameraHubModel['helper']> = {}): CameraHubModel['helper'] {
  return {
    state: 'online',
    agentId: 'agent-1',
    version: '0.2.0',
    lastHeartbeatAt: '2026-09-02T11:59:30.000Z',
    nextAction: null,
    ...overrides,
  };
}

function input(overrides: Partial<HelperCopyInput> = {}): HelperCopyInput {
  return {
    helper: helper(),
    helpers: [{ state: 'online' }],
    multipleHelpersOnline: false,
    configuredCameraCount: 2,
    watchingCameraCount: 1,
    ...overrides,
  };
}

describe('HELPER_STATE_COPY', () => {
  it('discloses clip analysis in the shared get-Desktop description', () => {
    expect(HELPER_STATE_COPY.not_installed.description).toContain(CAMERA_PRIVACY_HEADING);
    expect(HELPER_STATE_COPY.not_installed.description).toContain('shelf area you select');
  });

  it('covers every helper state with a label, a title, a description and a tone', () => {
    expect(Object.keys(HELPER_STATE_COPY).sort()).toEqual([...EVERY_STATE].sort());
    for (const state of EVERY_STATE) {
      const copy = HELPER_STATE_COPY[state];
      expect(copy.label.trim().length).toBeGreaterThan(0);
      expect(copy.title.trim().length).toBeGreaterThan(0);
      expect(copy.description.trim().length).toBeGreaterThan(0);
      expect(['is-pos', 'is-aqua', 'is-warn']).toContain(HELPER_STATE_TONE[state]);
    }
  });

  it('keeps the web card’s exact words for the two states people see most', () => {
    expect(HELPER_STATE_COPY.online).toEqual({
      label: 'Online',
      title: 'Camera runtime is online',
      description: 'This workspace connection is ready to manage the location’s network cameras.',
    });
    expect(HELPER_STATE_COPY.offline).toEqual({
      label: 'Offline',
      title: 'Camera runtime is not reporting',
      description:
        'Turn on the facility computer and open the camera runtime. Monitoring resumes when it reconnects.',
    });
  });

  it('never carries anything but words — no addresses, no credentials', () => {
    for (const state of EVERY_STATE) {
      expect(Object.keys(HELPER_STATE_COPY[state]).sort()).toEqual([
        'description',
        'label',
        'title',
      ]);
    }
  });
});

describe('runtime update steps', () => {
  it('names the update that exists, never a missing Update now button', () => {
    const copy = HELPER_STATE_COPY.update_required.description;
    for (const words of [
      'Check for updates',
      'tray icon (Windows)',
      'ProcureMate menu (Mac)',
      'standalone Camera Helper',
    ]) {
      expect(copy).toContain(words);
    }
    expect(copy).not.toContain('Update now to resume');
    expect(RUNTIME_UPDATE_STEPS).toBe(
      'In ProcureMate Desktop, choose Check for updates… from the tray icon (Windows) or the ProcureMate menu (Mac). An older standalone Camera Helper can’t update itself: install ProcureMate Desktop on that computer.',
    );
  });
});

describe('resolveHelperCopy', () => {
  it.each<HelperState>(['not_installed', 'offline', 'update_required', 'revoked'])(
    'renders the %s baseline untouched when nothing overrides it',
    (state) => {
      const copy = resolveHelperCopy(input({ helper: helper({ state }), helpers: [] }));
      expect(copy).toEqual({
        presentation: state,
        tone: HELPER_STATE_TONE[state],
        ...HELPER_STATE_COPY[state],
      });
    },
  );

  it('tells a revoked runtime that is too old to pair to update first, not to reconnect', () => {
    const revoked = helper({
      state: 'revoked',
      nextAction: { kind: 'link', label: 'Update ProcureMate Desktop first', href: '/desktop' },
    });
    expect(helperNeedsUpdateBeforePairing(revoked)).toBe(true);
    expect(resolveHelperCopy(input({ helper: revoked, helpers: [] }))).toEqual({
      presentation: 'update_first',
      tone: 'is-warn',
      label: 'Update first',
      title: 'Update before reconnecting',
      description: `Update this camera runtime on the facility computer, then reconnect it with this workspace. In ProcureMate Desktop, choose Check for updates… from the tray icon (Windows) or the ProcureMate menu (Mac). An older standalone Camera Helper can’t update itself: install ProcureMate Desktop on that computer.`,
    });
  });

  it('keeps the plain reconnect words for a revoked runtime whose version is fine', () => {
    const revoked = helper({
      state: 'revoked',
      nextAction: { kind: 'link', label: 'Reconnect camera runtime', href: '/camera/connect' },
    });
    expect(helperNeedsUpdateBeforePairing(revoked)).toBe(false);
    expect(resolveHelperCopy(input({ helper: revoked, helpers: [] }))).toMatchObject({
      presentation: 'revoked',
      label: 'Reconnect',
      title: 'Camera runtime was disconnected',
    });
  });

  it('warns about two runtimes online with the count, outranking every other branch', () => {
    const copy = resolveHelperCopy(
      input({
        helper: helper({
          state: 'revoked',
          nextAction: { kind: 'link', label: 'Update first', href: '/desktop' },
        }),
        helpers: [{ state: 'online' }, { state: 'online' }, { state: 'offline' }],
        multipleHelpersOnline: true,
      }),
    );
    expect(copy).toEqual({
      presentation: 'multiple_online',
      tone: 'is-warn',
      label: '2 online',
      title: '2 camera runtimes are online',
      description:
        'Keep inventory counting on one computer per camera. On another computer, choose View camera only in Camera setup. Disconnect runtimes you no longer use.',
    });
  });

  it('says an online runtime has no cameras connected when none are past setup', () => {
    expect(resolveHelperCopy(input({ configuredCameraCount: 0, watchingCameraCount: 0 }))).toEqual({
      presentation: 'online',
      tone: 'is-pos',
      label: 'Online',
      title: 'Camera runtime is online — no cameras connected',
      description: 'The runtime is ready. Add a camera and select its shelf area.',
    });
  });

  it('says how many configured cameras are not watching, singular and plural', () => {
    expect(
      resolveHelperCopy(input({ configuredCameraCount: 3, watchingCameraCount: 0 })).description,
    ).toBe('3 cameras are configured, but none are actively watching right now.');
    expect(
      resolveHelperCopy(input({ configuredCameraCount: 1, watchingCameraCount: 0 })).description,
    ).toBe('1 camera is configured, but none are actively watching right now.');
  });

  it('counts the watching cameras in the description, keeping the online title', () => {
    expect(resolveHelperCopy(input({ configuredCameraCount: 2, watchingCameraCount: 1 }))).toEqual({
      presentation: 'online',
      tone: 'is-pos',
      label: 'Online',
      title: 'Camera runtime is online',
      description: '1 of 2 cameras is actively watching.',
    });
    expect(
      resolveHelperCopy(input({ configuredCameraCount: 3, watchingCameraCount: 3 })).description,
    ).toBe('3 of 3 cameras are actively watching.');
    expect(
      resolveHelperCopy(input({ configuredCameraCount: 1, watchingCameraCount: 1 })).description,
    ).toBe('1 of 1 camera is actively watching.');
  });

  it.each([
    [
      'app_quit',
      'ProcureMate was closed on the facility computer 5m ago. Open ProcureMate there to resume monitoring.',
    ],
    [
      'system_shutdown',
      'The facility computer was shut down 5m ago. Turn it on and open ProcureMate to resume monitoring.',
    ],
    [
      'user_logoff',
      'The facility computer was signed out 5m ago. Sign back in and open ProcureMate to resume monitoring.',
    ],
    [
      'update',
      'ProcureMate was installing an update on the facility computer 5m ago. If monitoring has not resumed, open ProcureMate there.',
    ],
    [
      'restart',
      'Camera monitoring restarted on the facility computer 5m ago and has not reported since. Open ProcureMate there to check it.',
    ],
  ] as const)('names a %s stop in the offline description only', (reason, description) => {
    const copy = resolveHelperCopy(
      input({
        helper: helper({
          state: 'offline',
          lastStop: { reason, at: '2026-09-02T11:55:00.000Z', ago: '5m ago' },
        }),
      }),
    );
    expect(copy).toEqual({
      presentation: 'offline',
      tone: HELPER_STATE_TONE.offline,
      label: HELPER_STATE_COPY.offline.label,
      title: HELPER_STATE_COPY.offline.title,
      description,
    });
  });

  it.each(['signal', 'unknown'] as const)(
    'keeps the generic offline words for a %s stop',
    (reason) => {
      const copy = resolveHelperCopy(
        input({
          helper: helper({
            state: 'offline',
            lastStop: { reason, at: '2026-09-02T11:55:00.000Z', ago: '5m ago' },
          }),
        }),
      );
      expect(copy.description).toBe(HELPER_STATE_COPY.offline.description);
    },
  );

  it('never reads the clock: the age comes from the hub', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
      const copy = resolveHelperCopy(
        input({
          helper: helper({
            state: 'offline',
            lastStop: { reason: 'app_quit', at: '2026-09-02T11:59:50.000Z', ago: 'just now' },
          }),
        }),
      );
      expect(copy.description).toContain('closed on the facility computer just now');
    } finally {
      vi.useRealTimers();
    }
  });

  it('never rewrites the description of a runtime that is not online', () => {
    const copy = resolveHelperCopy(
      input({
        helper: helper({ state: 'offline' }),
        configuredCameraCount: 2,
        watchingCameraCount: 0,
      }),
    );
    expect(copy.description).toBe(HELPER_STATE_COPY.offline.description);
  });
});
