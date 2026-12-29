import { render, screen, within } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import PricingPage from '@/app/pricing/page';
import { SiteHeader } from '@/components/marketing/site-header';
import { Hero } from '../hero';
import { FinalCta } from '../final-cta';

describe('public trial entry points', () => {
  it.each([Hero, FinalCta, SiteHeader])('sends the generic trial action to signup', (Component) => {
    render(<Component />);
    expect(screen.getByRole('link', { name: /Start free trial/ })).toHaveAttribute(
      'href',
      '/signup',
    );
  });

  it('carries each pricing choice into signup and keeps desktop downloads separate', () => {
    // This server page's scroll animation is unrelated to its navigation contract.
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(<PricingPage />);
    const page = within(container);
    expect(
      page
        .getAllByRole('link', { name: /Start free trial/ })
        .map((link) => link.getAttribute('href')),
    ).toEqual(['/signup', '/signup?plan=starter', '/signup?plan=pro', '/signup']);
    expect(container.querySelector('a[href="/desktop"]')).not.toBeNull();
  });
});
