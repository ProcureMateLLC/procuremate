import * as SplashScreen from 'expo-splash-screen';
import type { render as renderNative } from '@testing-library/react-native/pure';
import type { AppProviders as AppProvidersComponent } from '../app-providers';
import type * as ReactTypes from 'react';
import type { Text as NativeText } from 'react-native';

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

const mockPreventAutoHideAsync = jest.mocked(SplashScreen.preventAutoHideAsync);

type IsolatedProviderRuntime = Readonly<{
  AppProviders: typeof AppProvidersComponent;
  React: typeof ReactTypes;
  Text: typeof NativeText;
  render: typeof renderNative;
}>;

it('starts one splash attempt at module initialization before StrictMode commits', async () => {
  const callOrder: string[] = [];
  mockPreventAutoHideAsync.mockReset();
  mockPreventAutoHideAsync.mockImplementation(() => {
    callOrder.push('prevent');

    return Promise.resolve(true);
  });

  let runtime: IsolatedProviderRuntime | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const React = require('react') as typeof ReactTypes;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Text } = require('react-native') as { Text: typeof NativeText };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { render } = require('@testing-library/react-native/pure') as {
      render: typeof renderNative;
    };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { AppProviders } = require('../app-providers') as {
      AppProviders: typeof AppProvidersComponent;
    };

    runtime = { AppProviders, React, Text, render };
  });

  expect(mockPreventAutoHideAsync).toHaveBeenCalledTimes(1);

  if (runtime === undefined) {
    throw new Error('AppProviders did not load');
  }
  const isolatedRuntime = runtime;

  function CommitMarker() {
    isolatedRuntime.React.useLayoutEffect(() => {
      callOrder.push('first-commit');
    }, []);

    return isolatedRuntime.React.createElement(
      isolatedRuntime.Text,
      undefined,
      'Native app content',
    );
  }

  const result = await isolatedRuntime.render(
    isolatedRuntime.React.createElement(
      isolatedRuntime.React.StrictMode,
      undefined,
      isolatedRuntime.React.createElement(
        isolatedRuntime.AppProviders,
        undefined,
        isolatedRuntime.React.createElement(CommitMarker),
      ),
    ),
  );

  expect(await result.findByText('Native app content')).toBeTruthy();
  expect(mockPreventAutoHideAsync).toHaveBeenCalledTimes(1);
  expect(callOrder.indexOf('prevent')).toBeLessThan(callOrder.indexOf('first-commit'));

  await result.unmount();
});
