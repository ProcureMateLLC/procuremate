import { render, screen } from '@testing-library/react-native';
import { Text } from 'react-native';

import { PreferencesProvider, useAppPreferences } from '../preferences-provider';
import type { MobileProductQueryScope } from '../../query/query-key';
import type { AppPreferences } from '../store';

const firstScope = { userId: 'user-1', organizationId: 'org-1' } as const;
const secondScope = { userId: 'user-2', organizationId: 'org-2' } as const;

function Probe() {
  const { preferences } = useAppPreferences();
  return <Text>{preferences.colorMode}</Text>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

it('shows defaults immediately on scope switch and ignores a stale old-scope load', async () => {
  const first = deferred<AppPreferences>();
  const second = deferred<AppPreferences>();
  const store = {
    clear: jest.fn().mockResolvedValue(undefined),
    load: jest.fn((scope: MobileProductQueryScope) =>
      scope.userId === firstScope.userId ? first.promise : second.promise,
    ),
    save: jest.fn().mockResolvedValue(undefined),
  };
  const view = await render(
    <PreferencesProvider scope={firstScope} store={store}>
      <Probe />
    </PreferencesProvider>,
  );
  expect(screen.getByText('light')).toBeTruthy();

  await view.rerender(
    <PreferencesProvider scope={secondScope} store={store}>
      <Probe />
    </PreferencesProvider>,
  );
  expect(screen.getByText('light')).toBeTruthy();

  first.resolve({ colorMode: 'dark', reduceMotion: true, textSize: 'extra_large' });
  await Promise.resolve();
  expect(screen.queryByText('dark')).toBeNull();

  second.resolve({ colorMode: 'system', reduceMotion: false, textSize: 'large' });
  expect(await screen.findByText('system')).toBeTruthy();
});
