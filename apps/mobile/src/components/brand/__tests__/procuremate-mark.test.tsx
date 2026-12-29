import { render } from '@testing-library/react-native';

import { ProcureMateMark } from '../procuremate-mark';

it('identifies the ProcureMate mark to screen readers', async () => {
  const { getByLabelText } = await render(<ProcureMateMark />);

  expect(getByLabelText('ProcureMate')).toBeTruthy();
});

it('renders the supplied white wordmark for native authentication', async () => {
  const { getByLabelText } = await render(<ProcureMateMark kind="wordmark" variant="white" />);

  expect(getByLabelText('ProcureMate AI').props.style).toEqual(
    expect.objectContaining({ height: 42, width: 203 }),
  );
});
