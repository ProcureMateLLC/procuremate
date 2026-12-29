import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { CameraPlanCallout } from '@/components/camera/camera-plan-callout';

// Lets one test change Pro's price and included cameras, to show the default
// card reads them from BILLING_PLANS instead of repeating today's numbers.
const proOverride = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('@/lib/billing/pricing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/billing/pricing')>();
  return {
    ...actual,
    BILLING_PLANS: {
      ...actual.BILLING_PLANS,
      get pro() {
        return { ...actual.BILLING_PLANS.pro, ...proOverride.current };
      },
    },
  };
});

afterEach(() => {
  proOverride.current = {};
  cleanup();
});

describe('<CameraPlanCallout> with no camera allowance', () => {
  it('states the Pro price and included camera without offering a trial', () => {
    const { container } = render(<CameraPlanCallout />);
    expect(
      screen.getByRole('heading', { name: 'Add camera monitoring with Pro' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Pro is $500/month with 1 camera included. Buildings and rooms are unlimited. Inventory works without it.',
      ),
    ).toBeInTheDocument();
    // Nobody who sees this card has a trial: an unexpired trial always has a camera.
    expect(container).not.toHaveTextContent(/trial/i);
    expect(screen.getByRole('link', { name: 'View plans' })).toHaveAttribute(
      'href',
      '/settings?tab=billing',
    );
  });

  it('takes the price and camera count from BILLING_PLANS', () => {
    proOverride.current = { monthlyUsd: 650, includedCameras: 2 };
    render(<CameraPlanCallout />);
    expect(
      screen.getByText(
        'Pro is $650/month with 2 cameras included. Buildings and rooms are unlimited. Inventory works without it.',
      ),
    ).toBeInTheDocument();
  });
});

describe('<CameraPlanCallout allSlotsInUse>', () => {
  it('says every slot is in use and links to Billing for a paid plan', () => {
    render(<CameraPlanCallout allSlotsInUse={{ trial: false }} />);
    expect(
      screen.getByRole('heading', { name: 'All your plan’s cameras are in use' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(
      'To add another camera, add one in Billing first ($100 a month). You can still fix or move a camera you already have.',
    );
    expect(screen.getByRole('link', { name: 'Add a camera in Billing' })).toHaveAttribute(
      'href',
      '/settings?tab=billing',
    );
  });

  it('tells a trial that a second camera needs Pro', () => {
    render(<CameraPlanCallout allSlotsInUse={{ trial: true }} />);
    expect(
      screen.getByRole('heading', { name: 'Your trial’s camera is in use' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(
      'The free trial includes one camera. To add another, choose Pro with a card in Billing and add a camera ($100 a month each). You can still fix or move the camera you have.',
    );
    // A trial cannot add a camera in Billing until it chooses Pro with a card.
    expect(screen.getByRole('link', { name: 'Review billing' })).toHaveAttribute(
      'href',
      '/settings?tab=billing',
    );
    expect(screen.queryByRole('link', { name: 'Add a camera in Billing' })).toBeNull();
  });
});

describe('<CameraPlanCallout overCapacity>', () => {
  it('keeps the paused-monitoring card unchanged', () => {
    render(<CameraPlanCallout overCapacity />);
    expect(
      screen.getByRole('heading', { name: 'Camera monitoring is paused' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Your configured cameras exceed your plan allowance. Disconnect an extra camera or add camera capacity in Billing to resume monitoring.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View plans' })).toHaveAttribute(
      'href',
      '/settings?tab=billing',
    );
  });
});
