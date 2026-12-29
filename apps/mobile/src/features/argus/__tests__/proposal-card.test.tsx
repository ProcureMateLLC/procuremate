import type { UserRole, WriteProposal } from '@procuremate/shared-types';
import { cleanup, fireEvent, render, screen } from '@testing-library/react-native';

import { AppThemeProvider } from '../../../theme/use-app-theme';
import {
  ArgusProposalCard,
  type ArgusProposalCardProps,
  type ArgusProposalReceipt,
} from '../proposal-card';

const MESSAGE_ID = '11111111-1111-4111-8111-111111111111';
const rooms = [
  { id: '22222222-2222-4222-8222-222222222222', name: 'Clinic', buildingName: 'Main' },
  { id: '33333333-3333-4333-8333-333333333333', name: 'Clinic', buildingName: 'Annex' },
] as const;

const actionProposal = {
  tool: 'action',
  kind: 'receiving.check-in',
  display: {
    title: 'Check in Gloves',
    rows: [{ label: 'Item', value: 'Gloves' }],
    consequence: 'Lands in the Receiving room to be placed',
  },
  payload: { inventoryItemId: 'item-1', quantity: 12 },
  numbers: [{ key: 'quantity', label: 'Quantity', value: 12, min: 1 }],
} as const satisfies WriteProposal;

const proposals = [
  {
    proposal: {
      tool: 'add-inventory',
      items: [{ name: 'Bandages', quantity: 8, unit: 'box' }],
      roomId: rooms[0].id,
      roomName: 'Clinic',
    },
    title: 'Add 1 item to Clinic',
  },
  { proposal: { tool: 'remember', content: 'Clinic is closed Fridays' }, title: 'Remember this' },
  {
    proposal: { tool: 'forget', memoryId: 'memory-1', content: 'Clinic is closed Fridays' },
    title: 'Forget this note',
  },
  {
    proposal: {
      tool: 'adjust-quantity',
      itemId: 'item-1',
      itemName: 'Bandages',
      delta: -3,
      reason: 'Used',
    },
    title: 'Adjust Bandages',
  },
  {
    proposal: {
      tool: 'soft-remove-item',
      itemId: 'item-1',
      itemName: 'Old stock',
      reason: 'Expired',
    },
    title: 'Remove Old stock',
  },
  {
    proposal: {
      tool: 'move-stock',
      itemId: 'item-1',
      itemName: 'Gloves',
      fromRoomName: 'Stockroom',
      toRoomId: rooms[0].id,
      toRoomName: 'Clinic',
      quantity: 4,
    },
    title: 'Move Gloves',
  },
  {
    proposal: {
      tool: 'snooze-rec',
      recId: 'rec-1',
      humanLabel: 'Switch vendor',
      until: '2026-09-01T00:00:00Z',
    },
    title: 'Snooze Switch vendor',
  },
  {
    proposal: { tool: 'unsnooze-rec', recId: 'rec-1', humanLabel: 'Switch vendor' },
    title: 'Wake up Switch vendor',
  },
  {
    proposal: { tool: 'dismiss-rec', recId: 'rec-1', humanLabel: 'Switch vendor' },
    title: 'Dismiss Switch vendor',
  },
  {
    proposal: {
      tool: 'accept-rec',
      recId: 'rec-1',
      humanLabel: 'Switch vendor',
      suggestedVendor: 'Medline',
      currentVendor: 'Acme',
      itemId: 'item-1',
    },
    title: 'Accept Switch vendor',
  },
  {
    proposal: { tool: 'set-optimization-mode', newMode: 'smart' },
    title: 'Set purchasing preference',
  },
  {
    proposal: {
      tool: 'confirm-invoice',
      invoiceId: 'invoice-1',
      vendorName: 'Acme',
      lines: [{ inventoryItemId: 'item-1', displayName: 'Gloves', quantity: 6, unitPrice: 4.5 }],
    },
    title: 'Confirm 1 invoice line from Acme',
  },
  {
    proposal: { tool: 'add-vendor', name: 'Sysco', website: 'https://sysco.example' },
    title: 'Add Sysco as a vendor',
  },
  {
    proposal: { tool: 'remove-vendor', vendorId: 'vendor-1', vendorName: 'Sysco' },
    title: 'Remove Sysco as a vendor',
  },
  {
    proposal: {
      tool: 'edit-inventory',
      itemId: 'item-1',
      itemName: 'Water',
      diff: { displayName: { from: 'Water', to: 'Bottled water' } },
    },
    title: 'Edit Water',
  },
  {
    proposal: { tool: 'find-savings', scope: 'item', itemId: 'item-1', itemName: 'Gloves' },
    title: 'Find savings for Gloves',
  },
  {
    proposal: { tool: 'find-savings', scope: 'bulk', eligibleCount: 5 },
    title: 'Find savings across inventory',
  },
  {
    proposal: {
      tool: 'file-intake',
      attachment: { path: 'org/o/file.jpg', mime: 'image/jpeg', name: 'file.jpg' },
      detected: 'unknown',
      summary: {},
      lines: null,
      available: ['ignore'],
      suggested: ['ignore'],
    },
    title: 'Attached file',
  },
  { proposal: actionProposal, title: 'Check in Gloves' },
] as const satisfies readonly { proposal: WriteProposal; title: string }[];

afterEach(cleanup);

describe('ArgusProposalCard proposal matrix', () => {
  it.each(proposals)(
    'renders the persisted $proposal.tool variant',
    async ({ proposal, title }) => {
      await renderCard({ proposal });

      expect(screen.getByRole('header', { name: title })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Confirm' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    },
  );

  it('passes the exact persisted proposal and empty edit envelope to Confirm', async () => {
    const onConfirm = jest.fn();
    const proposal: WriteProposal = { tool: 'remember', content: 'Clinic is closed Fridays' };
    await renderCard({ onConfirm, proposal });

    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));

    expect(onConfirm).toHaveBeenCalledWith(MESSAGE_ID, proposal, {});
  });

  it('passes only the proposal message ID to Cancel', async () => {
    const onCancel = jest.fn();
    await renderCard({ onCancel, proposal: proposals[1].proposal });

    await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));

    expect(onCancel).toHaveBeenCalledWith(MESSAGE_ID);
  });

  it.each([
    { status: 'confirmed', label: 'Confirmed' },
    { status: 'cancelled', label: 'Cancelled' },
    { status: 'failed', label: 'Could not complete' },
  ] as const)(
    'renders a resolved $status receipt without live controls',
    async ({ status, label }) => {
      const receipt: ArgusProposalReceipt = {
        kind: 'receipt',
        proposalRef: MESSAGE_ID,
        status,
        ...(status === 'failed' ? { error: 'permission denied' } : {}),
      };
      await renderCard({ proposal: proposals[1].proposal, receipt });

      expect(screen.getByText(label)).toBeTruthy();
      expect(screen.queryByText('permission denied')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    },
  );

  it('labels an edited success and refuses a receipt for a different proposal', async () => {
    const edited: ArgusProposalReceipt = {
      kind: 'receipt',
      proposalRef: MESSAGE_ID,
      status: 'confirmed',
      edited: true,
    };
    const rendered = await renderCard({ proposal: proposals[1].proposal, receipt: edited });
    expect(screen.getByText('Confirmed with your edits')).toBeTruthy();

    await rendered.rerender(
      <AppThemeProvider>
        <ArgusProposalCard
          {...baseProps}
          proposal={proposals[1].proposal}
          receipt={{ ...edited, proposalRef: 'different-message' }}
        />
      </AppThemeProvider>,
    );
    expect(screen.queryByText('Confirmed with your edits')).toBeNull();
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeTruthy();
  });

  it('offers a fresh source-backed action after a non-permission failure', async () => {
    const onPrepareAgain = jest.fn();
    await renderCard({
      onPrepareAgain,
      proposal: proposals[3].proposal,
      receipt: {
        kind: 'receipt',
        proposalRef: MESSAGE_ID,
        status: 'failed',
        error: 'stale database conflict detail',
      },
    });

    expect(screen.getByText('Could not complete')).toBeTruthy();
    expect(screen.queryByText('stale database conflict detail')).toBeNull();
    expect(
      screen.getByText('Nothing changed. Ask Argus to prepare a fresh action before trying again.'),
    ).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Prepare again' }));
    expect(onPrepareAgain).toHaveBeenCalledWith(
      'Please prepare this action again: Adjust Bandages.',
    );
  });

  it('disables Prepare again while another Argus request is active', async () => {
    await renderCard({
      busy: true,
      onPrepareAgain: jest.fn(),
      proposal: proposals[3].proposal,
      receipt: {
        kind: 'receipt',
        proposalRef: MESSAGE_ID,
        status: 'failed',
        error: 'conflict',
      },
    });

    expect(screen.getByRole('button', { name: 'Prepare again' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );
  });

  it.each([
    proposals[6].proposal,
    proposals[7].proposal,
    proposals[8].proposal,
    proposals[9].proposal,
    proposals[10].proposal,
    proposals[12].proposal,
    proposals[13].proposal,
    proposals[15].proposal,
    proposals[16].proposal,
  ])('disables the admin-only $tool Confirm control for staff', async (proposal) => {
    await renderCard({ proposal, role: 'staff' });

    expect(
      screen.getByText(
        'A manager or owner must start this action in their own Argus conversation.',
      ),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Confirm' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );
    expect(
      screen.getByRole('button', { name: 'Cancel' }).props.accessibilityState?.disabled,
    ).not.toBe(true);
  });

  it('keeps a staff inventory correction confirmable', async () => {
    await renderCard({ proposal: proposals[3].proposal, role: 'staff' });
    expect(
      screen.getByRole('button', { name: 'Confirm' }).props.accessibilityState?.disabled,
    ).not.toBe(true);
  });

  it.each([
    {
      tool: 'add-inventory',
      items: [],
      roomId: null,
      roomName: null,
    },
    {
      tool: 'adjust-quantity',
      itemId: 'item-1',
      itemName: 'Bandages',
      delta: 0,
      reason: 'Correction',
    },
    {
      tool: 'confirm-invoice',
      invoiceId: 'invoice-1',
      vendorName: 'Acme',
      lines: [],
    },
    {
      tool: 'edit-inventory',
      itemId: 'item-1',
      itemName: 'Bandages',
      diff: {},
    },
    { tool: 'find-savings', scope: 'bulk', eligibleCount: 0 },
    { tool: 'action', kind: 'team.invite', display: { title: ' ', rows: [] }, payload: {} },
  ] satisfies readonly WriteProposal[])(
    'renders structurally empty $tool history without mutation controls',
    async (proposal) => {
      await renderCard({ proposal });
      expect(screen.getByText('Nothing to apply from this saved suggestion.')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    },
  );
});

describe('ArgusProposalCard editable proposals', () => {
  it('sends a corrected nonzero whole-number adjustment', async () => {
    const onConfirm = jest.fn();
    const proposal = proposals[3].proposal;
    await renderCard({ onConfirm, proposal });

    await fireEvent.changeText(screen.getByLabelText('Change Bandages by'), '-8');
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));

    expect(onConfirm).toHaveBeenCalledWith(MESSAGE_ID, proposal, {
      edits: { tool: 'adjust-quantity', delta: -8 },
    });
  });

  it.each(['0', '2.5', ''])('holds adjustment Confirm for invalid %p', async (value) => {
    await renderCard({ proposal: proposals[3].proposal });
    await fireEvent.changeText(screen.getByLabelText('Change Bandages by'), value);
    expect(screen.getByRole('button', { name: 'Confirm' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );
    expect(screen.getByText('Enter a nonzero whole number.')).toBeTruthy();
  });

  it('sends a corrected positive whole-number move', async () => {
    const onConfirm = jest.fn();
    const proposal = proposals[5].proposal;
    await renderCard({ onConfirm, proposal });
    await fireEvent.changeText(screen.getByLabelText('Units of Gloves to move'), '9');
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
    expect(onConfirm).toHaveBeenCalledWith(MESSAGE_ID, proposal, {
      edits: { tool: 'move-stock', quantity: 9 },
    });
  });

  it.each(['0', '-1', '1.5'])('holds move Confirm for invalid %p', async (value) => {
    await renderCard({ proposal: proposals[5].proposal });
    await fireEvent.changeText(screen.getByLabelText('Units of Gloves to move'), value);
    expect(screen.getByRole('button', { name: 'Confirm' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );
    expect(screen.getByText('Enter at least one whole unit.')).toBeTruthy();
  });

  it('keeps add-item edits positionally aligned and accepts zero', async () => {
    const onConfirm = jest.fn();
    const proposal: WriteProposal = {
      tool: 'add-inventory',
      items: [
        { name: 'Bandages', quantity: 8, unit: 'box' },
        { name: 'Gloves', quantity: 2, unit: 'case' },
      ],
      roomId: rooms[0].id,
      roomName: 'Clinic',
    };
    await renderCard({ onConfirm, proposal });
    await fireEvent.changeText(screen.getByLabelText('Quantity of Bandages'), '0');
    await fireEvent.changeText(screen.getByLabelText('Quantity of Gloves'), '5');
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
    expect(onConfirm).toHaveBeenCalledWith(MESSAGE_ID, proposal, {
      edits: { tool: 'add-inventory', quantities: [0, 5] },
    });
  });

  it.each(['-1', '1.5', ''])('holds add-item Confirm for invalid %p', async (value) => {
    await renderCard({ proposal: proposals[0].proposal });
    await fireEvent.changeText(screen.getByLabelText('Quantity of Bandages'), value);
    expect(screen.getByRole('button', { name: 'Confirm' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );
    expect(screen.getByText('Enter a whole number, zero or more.')).toBeTruthy();
  });

  it('requires and sends one source-backed room for an unplaced add', async () => {
    const onConfirm = jest.fn();
    const proposal: WriteProposal = {
      ...proposals[0].proposal,
      roomId: null,
      roomName: null,
    };
    await renderCard({ onConfirm, proposal });
    expect(screen.getByRole('button', { name: 'Confirm' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );
    await fireEvent.press(screen.getByRole('button', { name: 'Clinic · Annex' }));
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
    expect(onConfirm).toHaveBeenCalledWith(MESSAGE_ID, proposal, {
      roomId: rooms[1].id,
    });
  });

  it('explains an unavailable room and keeps Confirm disabled', async () => {
    await renderCard({
      proposal: { ...proposals[0].proposal, roomId: null, roomName: null },
      rooms: [],
    });
    expect(
      screen.getByText(
        'No rooms are available. Ask the workspace owner to add one, then return here.',
      ),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Confirm' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );
  });

  it('points an authorized manager to the real secure locations handoff', async () => {
    await renderCard({
      canManageLocations: true,
      proposal: { ...proposals[0].proposal, roomId: null, roomName: null },
      rooms: [],
    });

    expect(
      screen.getByText(
        'No rooms are available. Open More and choose “Manage locations on the web” to add one, then return here.',
      ),
    ).toBeTruthy();
  });

  it('gives staff the correct room-management handoff', async () => {
    await renderCard({
      proposal: { ...proposals[0].proposal, roomId: null, roomName: null },
      role: 'staff',
      rooms: [],
    });

    expect(
      screen.getByText(
        'No rooms are available. Ask a manager or owner to add one, then return here.',
      ),
    ).toBeTruthy();
  });

  it.each([
    { label: 'Loading rooms…', roomsLoading: true },
    { label: 'Rooms could not load. Try again above.', roomsError: true },
  ])('truthfully reports $label while room choices are unavailable', async (state) => {
    await renderCard({
      proposal: { ...proposals[0].proposal, roomId: null, roomName: null },
      rooms: [],
      ...state,
    });
    expect(screen.getByText(state.label)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Confirm' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );
  });

  it('holds Confirm when a persisted add starts with a non-whole quantity', async () => {
    await renderCard({
      proposal: {
        ...proposals[0].proposal,
        items: [{ name: 'Bandages', quantity: 1.5, unit: 'box' }],
      },
    });
    expect(screen.getByText('Enter a whole number, zero or more.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Confirm' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );
  });

  it('keeps a multi-line add blocked until every persisted invalid quantity is corrected', async () => {
    const onConfirm = jest.fn();
    const proposal: WriteProposal = {
      ...proposals[0].proposal,
      items: [
        { name: 'Bandages', quantity: 1.5, unit: 'box' },
        { name: 'Gloves', quantity: -2, unit: 'case' },
      ],
    };
    await renderCard({ onConfirm, proposal });

    await fireEvent.changeText(screen.getByLabelText('Quantity of Bandages'), '2');
    expect(screen.getByRole('button', { name: 'Confirm' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );

    await fireEvent.changeText(screen.getByLabelText('Quantity of Gloves'), '3');
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
    expect(onConfirm).toHaveBeenCalledWith(MESSAGE_ID, proposal, {
      edits: { tool: 'add-inventory', quantities: [2, 3] },
    });
  });
});

describe('ArgusProposalCard action envelope', () => {
  const readOnlyAction: WriteProposal = {
    tool: 'action',
    kind: 'team.invite',
    display: {
      title: 'Invite alex@example.com',
      rows: [
        { label: 'Email', value: 'alex@example.com' },
        { label: 'Role', value: 'Manager — can change settings' },
      ],
    },
    payload: { email: 'alex@example.com', role: 'manager' },
  };

  it('renders the server-written rows and consequence read-only when nothing is editable', async () => {
    const onConfirm = jest.fn();
    await renderCard({ onConfirm, proposal: readOnlyAction });

    expect(screen.getByRole('header', { name: 'Invite alex@example.com' })).toBeTruthy();
    expect(screen.getByText('Email')).toBeTruthy();
    expect(screen.getByText('alex@example.com')).toBeTruthy();
    expect(screen.getByText('Manager — can change settings')).toBeTruthy();
    expect(screen.queryByText('Then')).toBeNull();
    expect(screen.queryByLabelText('Quantity')).toBeNull();

    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
    expect(onConfirm).toHaveBeenCalledWith(MESSAGE_ID, readOnlyAction, {});
  });

  // Once resolved the numbers rejoin the rows (they were fields while live), and
  // the receipt sentence — the one place an action's outcome is written down —
  // sits under the pill.
  it('shows every number and the receipt sentence once resolved', async () => {
    await renderCard({
      proposal: actionProposal,
      receipt: { kind: 'receipt', proposalRef: MESSAGE_ID, status: 'confirmed', edited: true },
      receiptText: '✓ Checked in 9 × Gloves into Receiving.',
    });

    expect(screen.getByText('Quantity')).toBeTruthy();
    expect(screen.getByText('12')).toBeTruthy();
    expect(screen.getByText('Confirmed with your edits')).toBeTruthy();
    expect(screen.getByText('Checked in 9 × Gloves into Receiving.')).toBeTruthy();
    expect(screen.queryByLabelText('Quantity')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
  });

  // When the invite email does not go out, this sentence carries the only link
  // that reaches the invitee, so it has to be copyable — a pill label is not.
  it('shows the receipt sentence as selectable text so a fallback link can be copied', async () => {
    const sentence =
      "Invited alex@example.com as manager. The email didn't go out — share this link: https://www.procuremateai.com/invite/accept?token=abc";
    await renderCard({
      proposal: readOnlyAction,
      receipt: { kind: 'receipt', proposalRef: MESSAGE_ID, status: 'confirmed' },
      receiptText: `✓ ${sentence}`,
    });

    expect(screen.getByText('Confirmed')).toBeTruthy();
    expect(screen.getByText(sentence)).toHaveProp('selectable', true);
  });

  // A confirm that wrote nothing says so without a check mark
  // (lib/chat/actions/purchasing.ts). A healthy "Confirmed with your edits" in
  // its place told the user the opposite: that their number was saved.
  it('shows a sentence without a check mark with no success pill and no edits claim', async () => {
    const sentence =
      'Someone already recorded Gloves as bought (5) — nothing changed, and the 3 on this card was not saved.';
    await renderCard({
      proposal: actionProposal,
      receipt: { kind: 'receipt', proposalRef: MESSAGE_ID, status: 'confirmed', edited: true },
      receiptText: sentence,
    });

    expect(screen.getByText(sentence)).toHaveProp('selectable', true);
    expect(screen.queryByText(/Confirmed/)).toBeNull();
    expect(screen.queryByText(/with your edits/)).toBeNull();
  });

  // The confirm route writes this placeholder before the action runs and
  // patches in the real sentence after; it is not an outcome to show.
  it('does not show the processing placeholder as the outcome', async () => {
    await renderCard({
      proposal: actionProposal,
      receipt: { kind: 'receipt', proposalRef: MESSAGE_ID, status: 'confirmed' },
      receiptText: '✓ Processing…',
    });

    expect(screen.getByText('Confirmed')).toBeTruthy();
    expect(screen.queryByText(/Processing/)).toBeNull();
  });

  it('shows the consequence as the final row and sends a corrected number keyed by the envelope', async () => {
    const onConfirm = jest.fn();
    await renderCard({ onConfirm, proposal: actionProposal });

    expect(screen.getByText('Then')).toBeTruthy();
    expect(screen.getByText('Lands in the Receiving room to be placed')).toBeTruthy();
    expect(screen.getByLabelText('Quantity')).toHaveProp('value', '12');

    await fireEvent.changeText(screen.getByLabelText('Quantity'), '9');
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
    expect(onConfirm).toHaveBeenCalledWith(MESSAGE_ID, actionProposal, {
      edits: { tool: 'action', numbers: { quantity: 9 } },
    });
  });

  it('sends every declared number, unchanged ones at their staged value', async () => {
    const onConfirm = jest.fn();
    const proposal: WriteProposal = {
      ...actionProposal,
      numbers: [
        { key: 'quantity', label: 'Quantity', value: 12, min: 1 },
        { key: 'unitPrice', label: 'Unit price', value: 4 },
      ],
    };
    await renderCard({ onConfirm, proposal });

    await fireEvent.changeText(screen.getByLabelText('Unit price'), '-3');
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
    expect(onConfirm).toHaveBeenCalledWith(MESSAGE_ID, proposal, {
      edits: { tool: 'action', numbers: { quantity: 12, unitPrice: -3 } },
    });
  });

  it.each(['0', '1.5', ''])("holds Confirm for %p below the number's min", async (value) => {
    await renderCard({ proposal: actionProposal });
    await fireEvent.changeText(screen.getByLabelText('Quantity'), value);
    expect(screen.getByRole('button', { name: 'Confirm' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );
    expect(screen.getByText('Enter a whole number of at least 1.')).toBeTruthy();
  });

  it('keeps a multi-number card blocked until every field is whole again', async () => {
    const onConfirm = jest.fn();
    const proposal: WriteProposal = {
      ...actionProposal,
      numbers: [
        { key: 'quantity', label: 'Quantity', value: 12, min: 1 },
        { key: 'unitPrice', label: 'Unit price', value: 4 },
      ],
    };
    await renderCard({ onConfirm, proposal });

    await fireEvent.changeText(screen.getByLabelText('Unit price'), '2.5');
    expect(screen.getByText('Enter a whole number.')).toBeTruthy();
    await fireEvent.changeText(screen.getByLabelText('Quantity'), '20');
    expect(screen.getByRole('button', { name: 'Confirm' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );

    await fireEvent.changeText(screen.getByLabelText('Unit price'), '3');
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
    expect(onConfirm).toHaveBeenCalledWith(MESSAGE_ID, proposal, {
      edits: { tool: 'action', numbers: { quantity: 20, unitPrice: 3 } },
    });
  });

  it('holds Confirm once a sibling is edited while a staged number the server wrote is still invalid', async () => {
    const onConfirm = jest.fn();
    const proposal: WriteProposal = {
      ...actionProposal,
      numbers: [
        { key: 'quantity', label: 'Quantity', value: 0.5, min: 1 },
        { key: 'unitPrice', label: 'Unit price', value: 4 },
      ],
    };
    await renderCard({ onConfirm, proposal });

    await fireEvent.changeText(screen.getByLabelText('Unit price'), '3');
    expect(screen.getByText('Enter a whole number of at least 1.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Confirm' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );

    await fireEvent.changeText(screen.getByLabelText('Quantity'), '2');
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
    expect(onConfirm).toHaveBeenCalledWith(MESSAGE_ID, proposal, {
      edits: { tool: 'action', numbers: { quantity: 2, unitPrice: 3 } },
    });
  });

  it("does not hold Confirm on a staged number the server wrote, only on the user's own edits", async () => {
    const onConfirm = jest.fn();
    const proposal: WriteProposal = {
      ...actionProposal,
      numbers: [{ key: 'quantity', label: 'Quantity', value: 0.5, min: 1 }],
    };
    await renderCard({ onConfirm, proposal });

    expect(
      screen.getByRole('button', { name: 'Confirm' }).props.accessibilityState?.disabled,
    ).not.toBe(true);
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
    expect(onConfirm).toHaveBeenCalledWith(MESSAGE_ID, proposal, {});
  });

  it("leaves Confirm to the server gate for staff instead of guessing the action's role", async () => {
    await renderCard({ proposal: actionProposal, role: 'staff' });

    expect(
      screen.queryByText(
        'A manager or owner must start this action in their own Argus conversation.',
      ),
    ).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Confirm' }).props.accessibilityState?.disabled,
    ).not.toBe(true);
  });

  it('disables the number field while a request is in flight', async () => {
    await renderCard({ busy: true, operation: 'confirm', proposal: actionProposal });
    expect(screen.getByLabelText('Quantity')).toBeDisabled();
  });
});

describe('ArgusProposalCard historical file intake', () => {
  const fileProposal: Extract<WriteProposal, { tool: 'file-intake' }> = {
    tool: 'file-intake',
    attachment: { path: 'org/o/receipt.jpg', mime: 'image/jpeg', name: 'receipt.jpg' },
    detected: 'receipt',
    summary: {
      vendorName: 'Acme',
      lineItemCount: 1,
      items: [{ name: 'Gloves', quantity: 3, unit: 'box' }],
    },
    lines: null,
    available: ['create-invoice', 'save-receipt', 'add-inventory', 'ignore'],
    suggested: ['save-receipt'],
  };

  it('requires a room for save-receipt because that action stocks detected items implicitly', async () => {
    const onConfirm = jest.fn();
    await renderCard({ onConfirm, proposal: fileProposal });
    expect(
      screen.getByText('Saving a receipt also adds its detected items to inventory.'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Confirm' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );
    await fireEvent.press(screen.getByRole('button', { name: 'Clinic · Main' }));
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
    expect(onConfirm).toHaveBeenCalledWith(MESSAGE_ID, fileProposal, {
      roomId: rooms[0].id,
      selectedActions: ['save-receipt'],
    });
  });

  it('combines invoice creation with an explicit inventory add, then clears both with Ignore', async () => {
    await renderCard({ proposal: { ...fileProposal, suggested: ['create-invoice'] } });
    await fireEvent.press(screen.getByRole('button', { name: 'Add to inventory' }));
    expect(screen.getByRole('button', { name: 'Create invoice' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ selected: true }),
    );
    expect(screen.getByRole('button', { name: 'Add to inventory' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ selected: true }),
    );
    await fireEvent.press(screen.getByRole('button', { name: 'Ignore — keep as context' }));
    expect(screen.getByRole('button', { name: 'Ignore — keep as context' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ selected: true }),
    );
    expect(screen.queryByText('Which room do these items go in?')).toBeNull();
  });

  it('does not ask for a room when a historical receipt has no detected items', async () => {
    const onConfirm = jest.fn();
    const emptyReceipt: typeof fileProposal = {
      ...fileProposal,
      summary: { lineItemCount: 0, items: [] },
    };
    await renderCard({ onConfirm, proposal: emptyReceipt });
    expect(screen.queryByText('Which room do these items go in?')).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
    expect(onConfirm).toHaveBeenCalledWith(MESSAGE_ID, emptyReceipt, {
      selectedActions: ['save-receipt'],
    });
  });

  it('filters unavailable persisted suggestions and waits for a real selection', async () => {
    await renderCard({
      proposal: {
        ...fileProposal,
        available: ['ignore'],
        suggested: ['save-receipt'],
      },
    });
    expect(screen.getByRole('button', { name: 'Confirm' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );
    await fireEvent.press(screen.getByRole('button', { name: 'Ignore — keep as context' }));
    expect(
      screen.getByRole('button', { name: 'Confirm' }).props.accessibilityState?.disabled,
    ).not.toBe(true);
  });

  it('does not expose a stale Add to inventory action when the file contains no items', async () => {
    await renderCard({
      proposal: {
        ...fileProposal,
        summary: { lineItemCount: 0, items: [] },
        available: ['add-inventory'],
        suggested: ['add-inventory'],
      },
    });
    expect(screen.getByText('Nothing to apply from this saved suggestion.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add to inventory' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
  });

  it('de-duplicates historical file actions instead of rendering duplicate controls', async () => {
    await renderCard({
      proposal: {
        ...fileProposal,
        available: ['create-invoice', 'create-invoice', 'ignore'],
        suggested: ['create-invoice'],
      },
    });
    expect(screen.getAllByRole('button', { name: 'Create invoice' })).toHaveLength(1);
  });
});

describe('ArgusProposalCard busy state', () => {
  it('disables action controls and numeric input while a real request is in flight', async () => {
    await renderCard({ busy: true, operation: 'confirm', proposal: proposals[3].proposal });
    expect(screen.getByRole('button', { name: 'Confirming' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ busy: true, disabled: true }),
    );
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );
    expect(screen.getByLabelText('Change Bandages by')).toBeDisabled();
  });

  it('labels only the active cancellation and leaves other busy cards free of false progress', async () => {
    const rendered = await renderCard({
      busy: true,
      operation: 'cancel',
      proposal: proposals[3].proposal,
    });
    expect(screen.getByRole('button', { name: 'Cancelling' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Confirm' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ busy: false, disabled: true }),
    );

    await rendered.rerender(
      <AppThemeProvider>
        <ArgusProposalCard {...baseProps} busy proposal={proposals[3].proposal} />
      </AppThemeProvider>,
    );
    expect(screen.queryByRole('button', { name: 'Confirming' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancelling' })).toBeNull();
  });
});

const baseProps = {
  busy: false,
  messageId: MESSAGE_ID,
  onCancel: jest.fn(),
  onConfirm: jest.fn(),
  role: 'manager' as UserRole,
  rooms,
} satisfies Omit<ArgusProposalCardProps, 'proposal'>;

async function renderCard(
  overrides: Partial<ArgusProposalCardProps> & Pick<ArgusProposalCardProps, 'proposal'>,
) {
  const props: ArgusProposalCardProps = { ...baseProps, ...overrides };
  return await render(
    <AppThemeProvider>
      <ArgusProposalCard {...props} />
    </AppThemeProvider>,
  );
}
