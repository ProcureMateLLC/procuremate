import type { FormEvent } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Spinner, SpinnerBlock } from '../spinner';
import { Button } from '../button';

describe('<Spinner>', () => {
  it('exposes its label inside a live region', () => {
    render(<Spinner label="Saving changes" />);
    // role="status" is a polite live region: what gets announced is its CONTENT,
    // not an accessible name, so assert on the text it carries.
    expect(screen.getByRole('status')).toHaveTextContent('Saving changes');
  });

  it('scales via the size token rather than a hardcoded class', () => {
    const { container } = render(<Spinner size="lg" />);
    expect(container.querySelector('.pm-spinner')).toHaveStyle({ '--pm-spinner-size': '24px' });
  });

  it('follows currentColor when placed on a coloured fill', () => {
    const { container } = render(<Spinner tone="oncolor" />);
    expect(container.querySelector('.pm-spinner')).toHaveClass('is-oncolor');
  });
});

describe('<SpinnerBlock>', () => {
  it('announces its label exactly once', () => {
    render(<SpinnerBlock label="Loading sign in" />);
    // The label is visible, so it must not ALSO be repeated in an sr-only node —
    // that would make a screen reader read it twice.
    expect(screen.getAllByText('Loading sign in')).toHaveLength(1);
    expect(screen.getByRole('status')).toBeInTheDocument();
  });
});

describe('<Button loading>', () => {
  it('marks itself busy and shows a spinner', () => {
    render(<Button loading>Save</Button>);
    expect(screen.getByRole('button')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('blocks a second click while working', () => {
    const onClick = vi.fn();
    render(
      <Button loading onClick={onClick}>
        Save
      </Button>,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(onClick).not.toHaveBeenCalled();
  });

  it('does not re-submit its form while loading', () => {
    // Every production `loading` call site is a type="submit" inside a <form>.
    // Dropping onClick alone does NOT stop native form submission, so without
    // preventDefault a second click fires another request — on /api/auth/login
    // that burns one of the user's 5-per-15-min attempts.
    const onSubmit = vi.fn((e: FormEvent) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <Button type="submit" loading>
          Sign in
        </Button>
      </form>,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('uses a contrasting spinner on the filled default variant', () => {
    // `variant` is undefined when omitted and cva fills in `default`, so keying
    // off the raw prop rendered an aqua ring on the aqua fill — invisible.
    const { container } = render(<Button loading>Save</Button>);
    expect(container.querySelector('button')?.className).toContain('bg-aqua');
    expect(container.querySelector('.pm-spinner')).toHaveClass('is-oncolor');
  });

  it('uses the aqua spinner on unfilled variants', () => {
    const { container } = render(
      <Button loading variant="outline">
        Save
      </Button>,
    );
    expect(container.querySelector('.pm-spinner')).not.toHaveClass('is-oncolor');
  });

  it('stays focusable while working so focus is not dropped mid-action', () => {
    render(<Button loading>Save</Button>);
    const btn = screen.getByRole('button');
    btn.focus();
    expect(btn).toHaveFocus();
  });

  it('clicks normally when not loading', () => {
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Save</Button>);
    fireEvent.click(screen.getByRole('button'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('does not inject a spinner into an asChild link', () => {
    render(
      <Button asChild loading>
        <a href="/x">Go</a>
      </Button>,
    );
    // Slot accepts exactly one child; injecting a spinner would crash it.
    expect(screen.getByRole('link', { name: 'Go' })).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
