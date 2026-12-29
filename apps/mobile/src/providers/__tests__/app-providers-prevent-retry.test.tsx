import { fireEvent, render, screen } from '@testing-library/react-native';
import { Text } from 'react-native';

import { AppProviders } from '../app-providers';

jest.mock('expo-font', () => ({
  useFonts: jest.fn(() => [true, null]),
}));

jest.mock('expo-splash-screen', () => ({
  hideAsync: jest.fn(() => Promise.resolve(undefined)),
  preventAutoHideAsync: jest
    .fn()
    .mockRejectedValueOnce(new Error('Could not prepare splash'))
    .mockResolvedValue(true),
}));

jest.mock('react-native-gesture-handler', () => {
  const { View } = jest.requireActual('react-native');

  return { GestureHandlerRootView: View };
});

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');

  return { SafeAreaProvider: View };
});

it('shows the exact prevent-splash error and retries into app content', async () => {
  await render(
    <AppProviders>
      <Text>Native app content</Text>
    </AppProviders>,
  );

  expect(await screen.findByText('Could not prepare splash')).toBeTruthy();

  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));

  expect(await screen.findByText('Native app content')).toBeTruthy();
});
