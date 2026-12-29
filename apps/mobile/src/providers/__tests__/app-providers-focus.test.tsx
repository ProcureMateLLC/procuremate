import { focusManager } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react-native';
import { AppState, Text, type AppStateStatus } from 'react-native';

import { AppProviders } from '../app-providers';

jest.mock('expo-font', () => ({
  useFonts: jest.fn(() => [true, null]),
}));

jest.mock('expo-splash-screen', () => ({
  hideAsync: jest.fn(() => Promise.resolve(undefined)),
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

it('bridges native foreground state to TanStack focus and removes the listener', async () => {
  let listener: ((status: AppStateStatus) => void) | undefined;
  const remove = jest.fn();
  const addEventListener = jest
    .spyOn(AppState, 'addEventListener')
    .mockImplementation((_type, nextListener) => {
      listener = nextListener;
      return { remove };
    });
  const setFocused = jest.spyOn(focusManager, 'setFocused');

  const view = await render(
    <AppProviders>
      <Text>Native app content</Text>
    </AppProviders>,
  );
  expect(await screen.findByText('Native app content')).toBeTruthy();
  expect(addEventListener).toHaveBeenCalledWith('change', expect.any(Function));

  await act(async () => listener?.('background'));
  expect(setFocused).toHaveBeenLastCalledWith(false);
  await act(async () => listener?.('active'));
  expect(setFocused).toHaveBeenLastCalledWith(true);

  await view.unmount();
  expect(remove).toHaveBeenCalledTimes(1);
  setFocused.mockRestore();
  addEventListener.mockRestore();
  focusManager.setFocused(undefined);
});
