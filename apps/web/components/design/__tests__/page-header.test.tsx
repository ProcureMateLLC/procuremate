import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PageHeader } from '../page-header';

describe('PageHeader', () => {
  it('renders exactly one level-1 heading with the title', () => {
    render(<PageHeader title="Inventory" />);
    const headings = screen.getAllByRole('heading', { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]).toHaveTextContent('Inventory');
    expect(headings[0]).toHaveClass('pm-page-head-title');
  });

  it('uses Title by default and Large title on request', () => {
    const { container, rerender } = render(<PageHeader title="Activity" />);
    expect(container.querySelector('header')).toHaveClass('pm-page-head');
    expect(container.querySelector('header')).not.toHaveClass('is-large');
    rerender(<PageHeader title="Good morning" size="large-title" />);
    expect(container.querySelector('header')).toHaveClass('pm-page-head', 'is-large');
  });

  it('puts the subtitle, back link and actions in their slots', () => {
    const { container } = render(
      <PageHeader
        title="Review changes"
        subtitle="3 changes wait for you"
        back={<button type="button">Inventory</button>}
        actions={<button type="button">Do it</button>}
      />,
    );
    expect(container.querySelector('.pm-page-head-sub')).toHaveTextContent(
      '3 changes wait for you',
    );
    expect(container.querySelector('.pm-page-head-back')).toContainElement(
      screen.getByRole('button', { name: 'Inventory' }),
    );
    expect(container.querySelector('.pm-page-head-actions')).toContainElement(
      screen.getByRole('button', { name: 'Do it' }),
    );
  });

  it('puts a thumbnail before the title when given one', () => {
    const { container } = render(
      <PageHeader title="Gloves" media={<span data-testid="thumb" />} />,
    );
    const lead = container.querySelector('.pm-page-head-lead');
    expect(lead?.querySelector('.pm-page-head-media')).toContainElement(
      screen.getByTestId('thumb'),
    );
    expect(lead).toContainElement(screen.getByRole('heading', { level: 1, name: 'Gloves' }));
  });

  it('keeps title controls beside the heading, not inside it', () => {
    render(
      <PageHeader
        title="Storage A"
        titleAccessory={<button type="button">Edit Storage A</button>}
      />,
    );
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading).toHaveTextContent(/^Storage A$/);
    expect(heading.parentElement).toHaveClass('pm-page-head-title-row');
    expect(heading.parentElement).toContainElement(
      screen.getByRole('button', { name: 'Edit Storage A' }),
    );
  });

  it('renders no actions slot when there are no actions', () => {
    const { container } = render(<PageHeader title="Settings" actions={null} />);
    expect(container.querySelector('.pm-page-head-actions')).toBeNull();
    expect(container.querySelector('.pm-page-head-back')).toBeNull();
    expect(container.querySelector('.pm-page-head-sub')).toBeNull();
  });
});
