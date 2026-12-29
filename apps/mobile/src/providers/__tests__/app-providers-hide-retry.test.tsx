import { fireEvent, render, screen } from '@testing-library/react-native';
import { Text } from 'react-native';
import * as SplashScreen from 'expo-splash-screen';

import { AppProviders } from '../app-providers';

jest.mock('expo-font', () => ({
  useFonts: jest.fn(() => [true, null]),
}));

jest.mock('expo-splash-screen', () => ({
  hideAsync: jest
    .fn()
    .mockRejectedValueOnce(new Error('Could not dismiss splash'))
    .mockResolvedValue(undefined),
  preventAutoHideAsync: jest.fn(() => Promise.resolve(true)),
}));

jest.mock('react-native-gesture-handler', () => {
  const { View } = jest.requireActual('react-native');

  return { GestureHandlerRootView: View };
});

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');

  return { SafeAreaProvider: View };
});

it('shows the exact hide-splash error and retries into app content', async () => {
  const ready = jest.fn();
  await render(
    <AppProviders onNativeSplashHidden={ready}>
      <Text>Native app content</Text>
    </AppProviders>,
  );

  await fireEvent(screen.getByTestId('startup-content'), 'layout');
  expect(await screen.findByText('Could not dismiss splash')).toBeTruthy();
  expect(ready).not.toHaveBeenCalled();

  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));

  expect(await screen.findByText('Native app content')).toBeTruthy();
  await fireEvent(screen.getByTestId('startup-content'), 'layout');
  expect(SplashScreen.hideAsync).toHaveBeenCalledTimes(2);
  expect(ready).toHaveBeenCalledTimes(1);
});
