type NativePermission = {
  granted: boolean;
  canAskAgain: boolean;
};

export type DevicePermission = {
  status: 'granted' | 'limited' | 'denied';
  canAskAgain: boolean;
  canOpenSettings: boolean;
};

export function normalizeDevicePermission(
  permission: NativePermission,
  limited = false,
): DevicePermission {
  if (limited) {
    return {
      status: 'limited',
      canAskAgain: permission.canAskAgain,
      canOpenSettings: true,
    };
  }

  return {
    status: permission.granted ? 'granted' : 'denied',
    canAskAgain: permission.canAskAgain,
    canOpenSettings: !permission.granted && !permission.canAskAgain,
  };
}
