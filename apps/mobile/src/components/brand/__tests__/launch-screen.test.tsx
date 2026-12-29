import { render, screen } from '@testing-library/react-native';
import { Animated } from 'react-native';

import { resolveAppTheme, useAppTheme } from '../../../theme/use-app-theme';
import { LaunchScreen } from '../launch-screen';

jest.mock('../../../theme/use-app-theme', () => ({
  ...jest.requireActual('../../../theme/use-app-theme'),
  useAppTheme: jest.fn(),
}));

afterEach(() => jest.restoreAllMocks());

it('shows the supplied brand and shelf without motion when reduced motion is enabled', async () => {
  jest.mocked(useAppTheme).mockReturnValue(resolveAppTheme('light', true));
  const timing = jest.spyOn(Animated, 'timing');
  await render(<LaunchScreen />);
  expect(screen.getByLabelText('ProcureMate AI')).toBeTruthy();
  expect(screen.getByLabelText('Supply boxes, wipes and soap on a shelf')).toBeTruthy();
  expect(screen.queryByTestId('launch-sweep')).toBeNull();
  expect(timing).not.toHaveBeenCalled();
});

it('stops the decorative sweep as soon as startup finishes', async () => {
  jest.mocked(useAppTheme).mockReturnValue(resolveAppTheme('light', false));
  const animation = { start: jest.fn(), stop: jest.fn(), reset: jest.fn() };
  const timing = jest.spyOn(Animated, 'timing').mockReturnValue(animation);
  const view = await render(<LaunchScreen />);
  expect(screen.getByTestId('launch-sweep')).toBeTruthy();
  expect(animation.start).toHaveBeenCalledTimes(1);
  expect(timing).toHaveBeenCalledWith(expect.any(Animated.Value), {
    toValue: 260,
    duration: 1200,
    useNativeDriver: true,
    isInteraction: false,
  });
  await view.unmount();
  expect(animation.stop).toHaveBeenCalledTimes(1);
});

it('starts motion only after native dismissal and stops if reduced motion becomes enabled', async () => {
  jest.mocked(useAppTheme).mockReturnValue(resolveAppTheme('light', false));
  const animation = { start: jest.fn(), stop: jest.fn(), reset: jest.fn() };
  const timing = jest.spyOn(Animated, 'timing').mockReturnValue(animation);
  const view = await render(<LaunchScreen active={false} />);
  expect(animation.start).not.toHaveBeenCalled();
  expect(timing).not.toHaveBeenCalled();
  await view.rerender(<LaunchScreen active />);
  expect(animation.start).toHaveBeenCalledTimes(1);
  jest.mocked(useAppTheme).mockReturnValue(resolveAppTheme('light', true));
  await view.rerender(<LaunchScreen active />);
  expect(animation.stop).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('launch-sweep')).toBeNull();
});
