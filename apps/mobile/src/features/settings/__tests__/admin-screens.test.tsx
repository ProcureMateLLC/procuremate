import { fireEvent, render, screen } from '@testing-library/react-native';
import { BillingScreen } from '../billing-screen';
import { NotificationRulesScreen } from '../notification-rules-screen';
import { TeamScreen } from '../team-screen';
import type { Billing } from '../../../lib/api/billing';
import { BillingSummary } from '../billing-summary';

const activeBilling: Billing = {
  status: 'active',
  trialEndsAt: '',
  locationCount: 2,
  monthlyUsd: 250,
  hasPaymentMethod: true,
  action: { kind: 'portal', label: 'Manage billing' },
  terms: [],
  details: {
    plan: 'starter',
    planName: 'Starter',
    includedCameras: 0,
    extraCameras: 0,
    portalAvailable: true,
    planChangeAllowed: true,
    planChangeBlockedReason: null,
    disclosureVersion: 'current',
  },
};

it('opens plan review without submitting a checkout or changing the subscription', async () => {
  const onReviewPlan = jest
    .fn()
    .mockResolvedValue('Plan settings opened. Return here after reviewing your plan.');
  const onManage = jest.fn();
  await render(
    <BillingScreen
      data={activeBilling}
      online
      onBack={jest.fn()}
      onRefresh={jest.fn()}
      onManage={onManage}
      onReviewPlan={onReviewPlan}
    />,
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Change plan or cameras' }));
  expect(onReviewPlan).toHaveBeenCalledTimes(1);
  expect(onManage).not.toHaveBeenCalled();
  expect(
    screen.getByText('Plan settings opened. Return here after reviewing your plan.'),
  ).toBeTruthy();
});

it('disables plan review while offline and keeps overdue accounts on payment recovery', async () => {
  const props = {
    data: activeBilling,
    onBack: jest.fn(),
    onRefresh: jest.fn(),
    onManage: jest.fn(),
    onReviewPlan: jest.fn(),
  };
  const view = await render(<BillingScreen {...props} online={false} />);
  expect(screen.getByRole('button', { name: 'Change plan or cameras' })).toBeDisabled();
  await view.rerender(
    <BillingScreen
      {...props}
      data={{
        ...activeBilling,
        status: 'past_due',
        details: {
          ...activeBilling.details!,
          planChangeAllowed: false,
          planChangeBlockedReason: 'Resolve the overdue payment before changing plans.',
        },
      }}
      online
    />,
  );
  expect(screen.getByRole('button', { name: 'Update plan' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Manage payment method' })).toBeEnabled();
});

it('requires explicit renewal consent before opening a checkout', async () => {
  const onManage = jest.fn().mockResolvedValue('Returned from secure billing.');
  await render(
    <BillingScreen
      data={{
        details: activeBilling.details,
        status: 'trialing',
        trialEndsAt: 'October 1, 2026',
        locationCount: 1,
        monthlyUsd: 250,
        hasPaymentMethod: false,
        action: { kind: 'checkout', label: 'Add payment method', secondaryPortal: false },
        terms: [{ label: 'Renewal', detail: 'Renews monthly until canceled.' }],
      }}
      online
      onBack={jest.fn()}
      onRefresh={jest.fn()}
      onManage={onManage}
    />,
  );
  expect(screen.getByRole('button', { name: 'Add payment method' })).toBeDisabled();
  await fireEvent.press(
    screen.getByRole('checkbox', { name: 'Agree to automatic monthly renewal' }),
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Add payment method' }));
  expect(onManage).toHaveBeenCalledWith('checkout');
});

it('uses typed plan identity and keeps actual overdue status after the payment handoff', async () => {
  const onManage = jest.fn().mockResolvedValue('Returned from secure billing.');
  await render(
    <BillingScreen
      data={{
        ...activeBilling,
        status: 'past_due',
        monthlyUsd: 999,
        details: { ...activeBilling.details!, planChangeAllowed: false },
      }}
      online
      onBack={jest.fn()}
      onRefresh={jest.fn()}
      onManage={onManage}
      onReviewPlan={jest.fn()}
    />,
  );
  expect(screen.getByText('Starter plan')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Manage payment method' }));
  expect(onManage).toHaveBeenCalledWith('portal');
  expect(screen.getByText('Payment overdue')).toBeTruthy();
  expect(screen.queryByText('Active')).toBeNull();
  expect(screen.getByRole('button', { name: 'Update plan' })).toBeDisabled();
});

it('requires fresh consent when renewal terms change and never guesses old-server checkout fields', async () => {
  const data: Billing = {
    ...activeBilling,
    status: 'trialing',
    action: { kind: 'checkout', label: 'Add payment method', secondaryPortal: false },
  };
  const props = { online: true, onBack: jest.fn(), onRefresh: jest.fn(), onManage: jest.fn() };
  const view = await render(<BillingScreen {...props} data={data} />);
  await fireEvent.press(screen.getByRole('checkbox'));
  expect(screen.getByRole('button', { name: 'Add payment method' })).toBeEnabled();
  await view.rerender(
    <BillingScreen {...props} data={{ ...data, details: { ...data.details!, extraCameras: 2 } }} />,
  );
  expect(screen.getByRole('button', { name: 'Add payment method' })).toBeDisabled();
  const legacy = { ...data };
  delete legacy.details;
  await view.rerender(<BillingScreen {...props} data={legacy} />);
  await fireEvent.press(screen.getByRole('checkbox'));
  expect(screen.getByRole('button', { name: 'Add payment method' })).toBeDisabled();
  expect(props.onManage).not.toHaveBeenCalled();
});

it('disables stale payment changes while keeping refresh available', async () => {
  await render(
    <BillingScreen
      data={activeBilling}
      online
      stale
      onBack={jest.fn()}
      onRefresh={jest.fn()}
      onManage={jest.fn()}
      onReviewPlan={jest.fn()}
    />,
  );
  expect(screen.getByRole('button', { name: 'Manage billing' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Change plan or cameras' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Refresh billing status' })).toBeEnabled();
});

it('labels cached billing rather than presenting an old Active status as current', async () => {
  await render(<BillingSummary data={activeBilling} stale onPress={jest.fn()} />);
  expect(screen.queryByText(/Active/)).toBeNull();
  expect(screen.getByText('Saved billing — open to refresh')).toBeTruthy();
});

it('saves the selected notification rules without changing other preferences', async () => {
  const initial = {
    notify_low_stock: true,
    notify_camera_offline: true,
    notify_review_queue: false,
    notify_daily_summary: false,
  };
  const onSave = jest.fn().mockResolvedValue('Notification rules saved.');
  await render(
    <NotificationRulesScreen
      initial={initial}
      disabled={false}
      onBack={jest.fn()}
      onSave={onSave}
    />,
  );
  await fireEvent(screen.getByLabelText('Daily summary'), 'valueChange', true);
  await fireEvent.press(screen.getByRole('button', { name: 'Save notification rules' }));
  expect(onSave).toHaveBeenCalledWith({ ...initial, notify_daily_summary: true });
  expect(screen.getByText('Notification rules saved.')).toBeTruthy();
});

it('prevents self-removal and only submits an invitation after a valid email', async () => {
  const onInvite = jest.fn().mockResolvedValue(true);
  await render(
    <TeamScreen
      data={{
        members: [
          { id: 'self', email: 'alex@example.com', name: 'Alex', role: 'owner', created_at: '' },
        ],
        invitations: [],
      }}
      currentUserId="self"
      busy={false}
      message={null}
      onBack={jest.fn()}
      onInvite={onInvite}
      onChangeRole={jest.fn()}
      onRemove={jest.fn()}
      onRevoke={jest.fn()}
    />,
  );
  await fireEvent.press(screen.getByRole('button', { name: /^Alex \(you\)/ }));
  expect(screen.queryByRole('button', { name: 'Remove access for alex@example.com' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Set alex@example.com to staff' })).toBeDisabled();
  await fireEvent.press(screen.getByRole('button', { name: 'Back to Team' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Invite someone' }));
  expect(screen.getByRole('button', { name: 'Send invitation' })).toBeDisabled();
  await fireEvent.changeText(screen.getByLabelText('Email'), 'staff@example.com');
  await fireEvent.press(screen.getByRole('button', { name: 'Send invitation' }));
  expect(onInvite).toHaveBeenCalledWith('staff@example.com', 'staff');
});
