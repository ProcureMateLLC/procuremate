import { describe, expect, it } from 'vitest';
import { LAST_REPORTED_AT_KEY, deviceInfoText, isSetupDismissed } from '../device-info';

describe('deviceInfoText', () => {
  it.each([null, undefined, ['setup_dismissed_at'], 42, 'setup_dismissed_at'])(
    'reads nothing from a device_info that is not a JSON object (%j)',
    (deviceInfo) => {
      expect(deviceInfoText(deviceInfo, 'setup_dismissed_at')).toBeNull();
    },
  );

  it('reads nothing from a missing, blank or non-string key', () => {
    expect(deviceInfoText({}, 'removed_room_name')).toBeNull();
    expect(deviceInfoText({ removed_room_name: '   ' }, 'removed_room_name')).toBeNull();
    expect(deviceInfoText({ removed_room_name: 7 }, 'removed_room_name')).toBeNull();
    expect(
      deviceInfoText({ removed_room_name: { name: 'Pantry' } }, 'removed_room_name'),
    ).toBeNull();
  });

  it('returns the value trimmed', () => {
    expect(deviceInfoText({ removed_room_name: '  Pantry ' }, 'removed_room_name')).toBe('Pantry');
    expect(
      deviceInfoText({ [LAST_REPORTED_AT_KEY]: '2026-09-23T12:00:00.000Z' }, LAST_REPORTED_AT_KEY),
    ).toBe('2026-09-23T12:00:00.000Z');
  });
});

describe('isSetupDismissed', () => {
  it('is true only when setup_dismissed_at is a non-empty string', () => {
    expect(isSetupDismissed({ setup_dismissed_at: '2026-09-20T10:00:00Z' })).toBe(true);
    expect(isSetupDismissed({ setup_dismissed_at: '' })).toBe(false);
    expect(isSetupDismissed({ setup_dismissed_at: true })).toBe(false);
    expect(isSetupDismissed({ agent_identity: 'mac:aa:bb' })).toBe(false);
    expect(isSetupDismissed(null)).toBe(false);
  });
});
