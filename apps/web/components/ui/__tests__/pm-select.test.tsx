import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PmSelect } from '../pm-select';

const options = [
  { value: 'all', label: 'All' },
  { value: 'again', label: 'Buy again' },
];

describe('PmSelect readiness', () => {
  it('does not expose options or change the selection while disabled', () => {
    const onChange = vi.fn();
    render(
      <PmSelect
        ariaLabel="Show items"
        value="all"
        options={options}
        onChange={onChange}
        disabled
      />,
    );
    const trigger = screen.getByRole('button', { name: 'Show items' });
    expect(trigger).toBeDisabled();
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('removes an open menu when disabled and supports selection once ready', () => {
    const onChange = vi.fn();
    const props = { ariaLabel: 'Show items', value: 'all', options, onChange };
    const { rerender } = render(<PmSelect {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show items' }));
    expect(screen.getByRole('listbox')).toBeVisible();
    rerender(<PmSelect {...props} disabled />);
    expect(screen.getByRole('button', { name: 'Show items' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
    rerender(<PmSelect {...props} />);
    fireEvent.click(screen.getByRole('option', { name: 'Buy again' }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith('again');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });
});
