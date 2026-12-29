import { act, fireEvent, render, screen } from '@testing-library/react-native';
import * as ReactNative from 'react-native';
import { StyleSheet } from 'react-native';

import { getPalette } from '../../../theme/tokens';
import { AppThemeProvider } from '../../../theme/use-app-theme';
import { Button } from '../button';

it('announces a loading button and prevents a duplicate press', async () => {
  const onPress = jest.fn();

  await render(<Button label="Create workspace" loading onPress={onPress} />);

  await fireEvent.press(screen.getByRole('button', { name: 'Creating workspace' }));

  expect(onPress).not.toHaveBeenCalled();
});

it('calls the supplied action when the button is ready', async () => {
  const onPress = jest.fn();

  await render(<Button label="Create workspace" onPress={onPress} />);

  await fireEvent.press(screen.getByRole('button', { name: 'Create workspace' }));

  expect(onPress).toHaveBeenCalledTimes(1);
});

it('keeps a concise visible label and a descriptive accessible name', async () => {
  const onPress = jest.fn();
  await render(
    <Button
      label="Approve"
      accessibilityLabel="Approve recommendation for Gloves"
      onPress={onPress}
    />,
  );
  expect(screen.getByText('Approve')).toBeTruthy();
  expect(screen.queryByText('Approve recommendation for Gloves')).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Approve recommendation for Gloves' }));
  expect(onPress).toHaveBeenCalledTimes(1);
});

it('accepts one immediate press and becomes available after an action settles', async () => {
  let settleAction: (() => void) | undefined;
  const onPress = jest.fn(
    () =>
      new Promise<void>((resolve) => {
        settleAction = resolve;
      }),
  );

  await render(<Button label="Save changes" onPress={onPress} />);

  const button = screen.getByRole('button', { name: 'Save changes' });
  await act(async () => {
    button.props.onClick();
    button.props.onClick();
  });

  expect(onPress).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Saving changes', busy: true })).toBeTruthy();

  await act(async () => {
    settleAction?.();
    await Promise.resolve();
  });

  await act(async () => {
    screen.getByRole('button', { name: 'Save changes' }).props.onClick();
  });

  expect(onPress).toHaveBeenCalledTimes(2);
});

it('uses the semantic readable foreground on a dark primary action', async () => {
  jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue('dark');

  await render(
    <AppThemeProvider preferences={{ colorMode: 'dark', reduceMotion: false, textSize: 'default' }}>
      <Button label="Confirm" onPress={jest.fn()} />
    </AppThemeProvider>,
  );

  expect(StyleSheet.flatten(screen.getByText('Confirm').props.style).color).toBe(
    getPalette('dark').navy,
  );
});
