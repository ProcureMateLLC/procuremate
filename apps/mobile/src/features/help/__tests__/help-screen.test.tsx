import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';

import { HOW_IT_WORKS_STEPS, PRIVACY_POSTURE_BULLETS } from '../copy';
import { HelpScreen } from '../help-screen';

function props() {
  return {
    onBack: jest.fn(),
    onEmailSupport: jest.fn().mockResolvedValue(undefined),
    onOpenPrivacyPolicy: jest.fn().mockResolvedValue(undefined),
    onReportProblem: jest.fn().mockResolvedValue(undefined),
    versionLabel: 'App version 1.4.0 (build 27)',
  };
}

it('explains the app in three steps and states the privacy posture in the web page’s words', async () => {
  await render(<HelpScreen {...props()} />);

  expect(screen.getByRole('header', { name: 'Help & privacy' })).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: /^Getting started\./ }));
  expect(screen.getByRole('header', { name: 'How ProcureMate works' })).toBeTruthy();
  for (const step of HOW_IT_WORKS_STEPS) {
    expect(screen.getByText(step.title)).toBeTruthy();
    expect(screen.getByText(step.detail)).toBeTruthy();
  }
  expect(screen.getByRole('header', { name: 'Privacy posture' })).toBeTruthy();
  for (const bullet of PRIVACY_POSTURE_BULLETS) {
    expect(screen.getByText(bullet)).toBeTruthy();
  }
  expect(screen.getByText('App version 1.4.0 (build 27)')).toBeTruthy();
});

it('shows whatever version line it is handed, including the unknown fallback', async () => {
  await render(<HelpScreen {...props()} versionLabel="App version unknown (build unknown)" />);
  expect(screen.getByText('App version unknown (build unknown)')).toBeTruthy();
});

it('opens the privacy policy, mails support and reports a problem through the exact actions', async () => {
  const input = props();
  await render(<HelpScreen {...input} />);

  const link = screen.getByRole('button', { name: /^Privacy policy\./ });
  expect(StyleSheet.flatten(link.props.style).minHeight).toBeGreaterThanOrEqual(44);
  await fireEvent.press(link);
  await fireEvent.press(screen.getByRole('button', { name: /^Contact support\./ }));
  await fireEvent.press(screen.getByRole('button', { name: 'Report a problem' }));
  await waitFor(() => expect(input.onReportProblem).toHaveBeenCalledTimes(1));
  expect(input.onOpenPrivacyPolicy).toHaveBeenCalledTimes(1);
  expect(input.onEmailSupport).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('says so in plain words, with a next step, when Mail cannot open', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const input = props();
  // What React Native actually rejects with — an internal, not a sentence for a person.
  const osError = new Error('Unable to open URL: mailto:support@procuremateai.com');
  input.onEmailSupport.mockRejectedValueOnce(osError);
  await render(<HelpScreen {...input} />);

  await fireEvent.press(screen.getByRole('button', { name: /^Contact support\./ }));
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent(/That did not open/);
  expect(
    screen.getByText(
      'Mail could not open on this phone. Write to support@procuremateai.com from any device.',
    ),
  ).toBeTruthy();
  expect(alert).not.toHaveTextContent(/Unable to open URL/);
  expect(warn).toHaveBeenCalledWith('help action failed', osError);

  // A later success clears the notice.
  await fireEvent.press(screen.getByRole('button', { name: 'Report a problem' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  warn.mockRestore();
});

it('never shows the browser’s own error when the privacy policy cannot open', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const input = props();
  input.onOpenPrivacyPolicy.mockRejectedValueOnce(
    new Error('Could not open URL: No Activity found to handle Intent'),
  );
  await render(<HelpScreen {...input} />);

  await fireEvent.press(screen.getByRole('button', { name: /^Privacy policy\./ }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/That did not open/);
  expect(screen.getByText('The privacy policy could not open on this phone.')).toBeTruthy();
  expect(screen.queryByText(/Intent/)).toBeNull();
  warn.mockRestore();
});

it('offers an explicit Back control', async () => {
  const input = props();
  await render(<HelpScreen {...input} />);
  await fireEvent.press(screen.getByRole('button', { name: 'Back' }));
  expect(input.onBack).toHaveBeenCalledTimes(1);
});
