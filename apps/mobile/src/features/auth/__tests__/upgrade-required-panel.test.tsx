import { fireEvent, render, screen } from '@testing-library/react-native';
import * as WebBrowser from 'expo-web-browser';
import { Platform } from 'react-native';

import { UpgradeRequiredPanel } from '../upgrade-required-panel';

jest.mock('expo-web-browser', () => ({
  openBrowserAsync: jest.fn(),
  WebBrowserResultType: { CANCEL: 'cancel' },
}));

const openBrowser = jest.mocked(WebBrowser.openBrowserAsync);
const originalPlatform = Platform.OS;

beforeEach(() => {
  jest.clearAllMocks();
  Platform.OS = 'ios';
  openBrowser.mockResolvedValue({ type: WebBrowser.WebBrowserResultType.CANCEL });
});

afterEach(() => {
  Platform.OS = originalPlatform;
});

it('explains how to update without repeating the error and opens a usable web fallback', async () => {
  await render(<UpgradeRequiredPanel onRetry={jest.fn()} />);

  expect(screen.getAllByText('Update ProcureMate to continue')).toHaveLength(1);
  expect(
    screen.getByText(/Install the latest ProcureMate update from TestFlight or the App Store/),
  ).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Use web app' }));
  expect(openBrowser).toHaveBeenCalledWith('https://www.procuremateai.com/dashboard');
});

it('rechecks bootstrap instead of granting access when retry is pressed', async () => {
  const retry = jest.fn();
  await render(<UpgradeRequiredPanel onRetry={retry} />);

  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(retry).toHaveBeenCalledTimes(1);
  expect(openBrowser).not.toHaveBeenCalled();
});

it('gives a manual fallback when opening the browser fails and permits another attempt', async () => {
  openBrowser.mockRejectedValueOnce(new Error('Browser unavailable'));
  await render(<UpgradeRequiredPanel onRetry={jest.fn()} />);

  await fireEvent.press(screen.getByRole('button', { name: 'Use web app' }));
  expect(screen.getByRole('alert')).toHaveTextContent(/Open www\.procuremateai\.com/);
  await fireEvent.press(screen.getByRole('button', { name: 'Use web app' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(openBrowser).toHaveBeenCalledTimes(2);
});

it('directs Android users to Google Play', async () => {
  Platform.OS = 'android';
  await render(<UpgradeRequiredPanel onRetry={jest.fn()} />);

  expect(screen.getByText(/Install the latest ProcureMate update from Google Play/)).toBeTruthy();
  expect(screen.queryByText(/TestFlight/)).toBeNull();
});
