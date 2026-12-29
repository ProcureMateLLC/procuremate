import { afterEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { RuntimeUpdateLink } from '@/app/(app)/camera/_components/runtime-update-link';

afterEach(() => {
  delete window.procuremateDesktopSetup;
});

describe('<RuntimeUpdateLink>', () => {
  it('sends a browser to the Desktop page', () => {
    render(<RuntimeUpdateLink />);
    expect(screen.getByRole('link', { name: 'Update ProcureMate Desktop' })).toHaveAttribute(
      'href',
      '/desktop',
    );
  });

  it('renders nothing inside a Desktop window, where the update is the tray or menu action', () => {
    window.procuremateDesktopSetup = true;
    const { container } = render(<RuntimeUpdateLink />);
    expect(container).toBeEmptyDOMElement();
  });
});
