import { render, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';

import { TermsAcceptance } from '../terms-acceptance';

it('gives the acceptance checkbox and both legal links 44 point touch targets', async () => {
  await render(<TermsAcceptance accepted={false} disabled={false} onChange={jest.fn()} />);

  const checkboxStyle = StyleSheet.flatten(
    screen.getByRole('checkbox', { name: 'Accept Terms and Privacy Policy' }).props.style,
  );
  expect(checkboxStyle.minHeight).toBeGreaterThanOrEqual(44);
  expect(checkboxStyle.minWidth).toBeGreaterThanOrEqual(44);

  for (const name of ['Terms of Service', 'Privacy Policy']) {
    const linkStyle = StyleSheet.flatten(screen.getByRole('link', { name }).props.style);
    expect(linkStyle.minHeight).toBeGreaterThanOrEqual(44);
    expect(linkStyle.minWidth).toBeGreaterThanOrEqual(44);
  }
});
