import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Tooltip } from '../tooltip';

describe('<Tooltip>', () => {
  it('renders the trigger child and shows the label on focus', async () => {
    render(
      <Tooltip label="Close">
        <button type="button" aria-label="Close">
          ✕
        </button>
      </Tooltip>,
    );

    // asChild → the trigger IS the button (no extra wrapper); aria-label is its name.
    const trigger = screen.getByRole('button', { name: 'Close' });
    expect(trigger).toBeInTheDocument();

    // Keyboard focus opens the tooltip; its content carries the label text.
    fireEvent.focus(trigger);
    expect(await screen.findAllByText('Close')).not.toHaveLength(0);
  });

  it('renders only the child when label is empty (no tooltip mounted)', () => {
    render(
      <Tooltip label="">
        <button type="button">child</button>
      </Tooltip>,
    );

    expect(screen.getByRole('button', { name: 'child' })).toBeInTheDocument();
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
});
