import { Linking } from 'react-native';

export async function openDeviceSettings(): Promise<void> {
  await Linking.openSettings();
}
