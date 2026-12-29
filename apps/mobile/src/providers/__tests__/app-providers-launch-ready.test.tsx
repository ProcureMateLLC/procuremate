import { act, fireEvent, render, screen } from '@testing-library/react-native';
import * as SplashScreen from 'expo-splash-screen';
import { useEffect } from 'react';
import { Text } from 'react-native';

import { AppProviders } from '../app-providers';

let mockFontsLoaded = false;

jest.mock('expo-font', () => ({ useFonts: () => [mockFontsLoaded, null] }));
jest.mock('expo-splash-screen', () => ({
  hideAsync: jest.fn(),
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

it('reports native readiness only after fonts, content layout and successful dismissal', async () => {
  let finishHide: (() => void) | undefined;
  jest.mocked(SplashScreen.hideAsync).mockReturnValue(
    new Promise<void>((resolve) => {
      finishHide = resolve;
    }),
  );
  const ready = jest.fn();
  const mounted = jest.fn();
  const unmounted = jest.fn();
  function Content() {
    useEffect(() => {
      mounted();
      return unmounted;
    }, []);
    return <Text>Native app content</Text>;
  }
  const tree = () => (
    <AppProviders onNativeSplashHidden={ready}>
      <Content />
    </AppProviders>
  );
  const view = await render(tree());
  expect(screen.queryByText('Native app content')).toBeNull();
  expect(SplashScreen.hideAsync).not.toHaveBeenCalled();

  mockFontsLoaded = true;
  await view.rerender(tree());
  expect(screen.getByText('Native app content')).toBeTruthy();
  expect(SplashScreen.hideAsync).not.toHaveBeenCalled();
  await fireEvent(screen.getByTestId('startup-content'), 'layout');
  expect(SplashScreen.hideAsync).toHaveBeenCalledTimes(1);
  expect(ready).not.toHaveBeenCalled();
  await act(async () => finishHide?.());
  expect(ready).toHaveBeenCalledTimes(1);

  await view.rerender(tree());
  await fireEvent(screen.getByTestId('startup-content'), 'layout');
  expect(SplashScreen.hideAsync).toHaveBeenCalledTimes(1);
  expect(ready).toHaveBeenCalledTimes(1);
  expect(mounted).toHaveBeenCalledTimes(1);
  expect(unmounted).not.toHaveBeenCalled();
});
