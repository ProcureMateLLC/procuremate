import { render, screen, within } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import PricingPage from '@/app/pricing/page';
import { Pricing } from '../pricing';

describe('public plan pricing', () => {
  it.each([Pricing, PricingPage])(
    'explains the monthly credit for every Pro camera, including its included camera',
    (Component) => {
      const container = document.createElement('div');
      container.innerHTML = renderToStaticMarkup(<Component />);
      const page = within(container);
      expect(page.queryByText('1,000 Argus tokens each month')).not.toBeNull();
      expect(
        page.queryByText(
          '9,000 Argus tokens each month, including your Pro camera, plus 6,000 for each paid extra camera slot',
        ),
      ).not.toBeNull();
      for (const amount of ['7,000', '9,000']) {
        expect(
          page.queryByText(
            `During your trial: ${amount} Argus tokens, including one camera slot. No card required.`,
          ),
        ).not.toBeNull();
      }
      expect(
        page.queryByText('Extra camera credit starts when its invoice is paid.'),
      ).not.toBeNull();
    },
  );

  it('shows Starter and Pro with no building charges', () => {
    const { container } = render(<Pricing />);
    const cards = container.querySelectorAll('.price-card');
    expect(cards).toHaveLength(2);

    const starter = within(cards[0] as HTMLElement);
    expect(starter.getByText('Starter')).toBeInTheDocument();
    expect(starter.getByText('$250')).toBeInTheDocument();
    expect(starter.getByText('Unlimited buildings, rooms, and users')).toBeInTheDocument();
    expect(starter.getByText(/Full Marketplace \/ Restock access/)).toBeInTheDocument();
    expect(starter.getByRole('link', { name: /Start free trial/ })).toHaveAttribute(
      'href',
      '/signup?plan=starter',
    );

    const pro = within(cards[1] as HTMLElement);
    expect(pro.getByText('Pro')).toBeInTheDocument();
    expect(pro.getByText('$500')).toBeInTheDocument();
    expect(pro.getByText(/Full Marketplace \/ Restock access/)).toBeInTheDocument();
    expect(pro.getByText('1 camera included')).toBeInTheDocument();
    expect(pro.getByText('Each additional camera $100/month')).toBeInTheDocument();
    expect(pro.getByRole('link', { name: /Start free trial/ })).toHaveAttribute(
      'href',
      '/signup?plan=pro',
    );
    expect(
      screen.queryByText(/additional locations|first location included/i),
    ).not.toBeInTheDocument();
  });

  it('states the hardware return condition beside the guarantee on both plans', () => {
    render(<Pricing />);
    expect(
      screen.getAllByText('60-day money-back guarantee; supplied hardware must be returned'),
    ).toHaveLength(2);
  });
});
