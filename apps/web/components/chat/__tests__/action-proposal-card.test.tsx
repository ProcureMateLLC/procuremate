import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ActionProposalCard } from '../action-proposal-card';
import type { WriteProposal, ChatMessagePayload } from '@/lib/chat/types';

type Receipt = Extract<ChatMessagePayload, { kind: 'receipt' }>;

describe('ActionProposalCard', () => {
  it('renders snooze-rec proposal with Confirm + Cancel buttons', () => {
    const proposal: WriteProposal = {
      tool: 'snooze-rec',
      recId: 'r-1',
      humanLabel: 'Bandages — Acme',
      until: '2026-06-01T00:00:00Z',
    };
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<ActionProposalCard proposal={proposal} onConfirm={onConfirm} onCancel={onCancel} />);
    expect(screen.getByText(/Bandages — Acme/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /confirm/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /cancel/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
    expect(onConfirm).toHaveBeenCalled();
  });

  it('renders add-inventory proposal with item list', () => {
    const proposal: WriteProposal = {
      tool: 'add-inventory',
      items: [{ name: 'Bandages', quantity: 50, unit: 'box' }],
      roomId: 'r-pantry',
      roomName: 'Pantry',
    };
    render(<ActionProposalCard proposal={proposal} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByText(/Bandages/)).toBeInTheDocument();
    // The quantity is now an editable field rather than static text, so assert
    // on its value — which is also a tighter check than a loose /50/ match.
    expect(screen.getByLabelText('Quantity of Bandages')).toHaveValue(50);
    expect(screen.getByText('box')).toBeInTheDocument();
  });

  it('renders adjust-quantity proposal with delta + reason', () => {
    const proposal: WriteProposal = {
      tool: 'adjust-quantity',
      itemId: 'i-1',
      itemName: 'Bandages',
      delta: -3,
      reason: 'used',
    };
    render(<ActionProposalCard proposal={proposal} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByText(/Bandages/)).toBeInTheDocument();
    expect(screen.getByText(/used/)).toBeInTheDocument();
  });

  it('hides Confirm/Cancel when a confirmed receipt is provided', () => {
    const proposal: WriteProposal = {
      tool: 'snooze-rec',
      recId: 'r-1',
      humanLabel: 'Bandages — Acme',
      until: '2026-06-01T00:00:00Z',
    };
    const receipt: Receipt = { kind: 'receipt', proposalRef: 'm-1', status: 'confirmed' };
    render(
      <ActionProposalCard
        proposal={proposal}
        receipt={receipt}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: /confirm/i })).not.toBeInTheDocument();
    expect(screen.getByText(/confirmed/i)).toBeInTheDocument();
  });

  it('shows failed receipt with sanitized error category', () => {
    const proposal: WriteProposal = {
      tool: 'snooze-rec',
      recId: 'r-1',
      humanLabel: 'X',
      until: '2026-06-01T00:00:00Z',
    };
    const receipt: Receipt = {
      kind: 'receipt',
      proposalRef: 'm-1',
      status: 'failed',
      error: 'permission denied',
    };
    render(
      <ActionProposalCard
        proposal={proposal}
        receipt={receipt}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByText(/permission denied/i)).toBeInTheDocument();
  });

  it('renders set-optimization-mode proposal', () => {
    const proposal: WriteProposal = { tool: 'set-optimization-mode', newMode: 'cheapest' };
    render(<ActionProposalCard proposal={proposal} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByText(/cheapest/i)).toBeInTheDocument();
  });

  describe('file-intake inventory card (one-click action selection)', () => {
    const inventoryProposal: WriteProposal = {
      tool: 'file-intake',
      attachment: { path: 'org/o/x.jpg', mime: 'image/jpeg', name: 'x.jpg' },
      detected: 'inventory',
      summary: { lineItemCount: 1 },
      lines: null,
      available: ['add-inventory', 'ignore'],
      suggested: ['add-inventory'],
    };

    // Stocking items needs a room (PM-168): the card shows a LocationPicker,
    // which fetches /api/locations and auto-selects when there is exactly one.
    beforeEach(() => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: [{ id: 'room-1', name: 'Pantry' }] }),
      }) as never;
    });

    it('keeps the pre-selected action confirmable no matter how many times it is clicked', async () => {
      const onConfirm = vi.fn();
      render(
        <ActionProposalCard
          proposal={inventoryProposal}
          onConfirm={onConfirm}
          onCancel={vi.fn()}
        />,
      );
      const addBtn = screen.getByRole('button', { name: /add to inventory/i });
      // The old toggle turned the pre-selected action OFF here, disabling Confirm.
      fireEvent.click(addBtn);
      fireEvent.click(addBtn);
      fireEvent.click(addBtn);
      const confirm = screen.getByRole('button', { name: /confirm/i });
      // Enabled once the single room auto-selects.
      await waitFor(() => expect(confirm).not.toBeDisabled());
      fireEvent.click(confirm);
      expect(onConfirm).toHaveBeenCalledWith(['add-inventory'], 'room-1');
    });

    it('lets the user switch to Ignore and back to Add to inventory in single clicks', async () => {
      const onConfirm = vi.fn();
      render(
        <ActionProposalCard
          proposal={inventoryProposal}
          onConfirm={onConfirm}
          onCancel={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: /ignore/i }));
      fireEvent.click(screen.getByRole('button', { name: /add to inventory/i }));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: /confirm/i })).not.toBeDisabled(),
      );
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
      expect(onConfirm).toHaveBeenCalledWith(['add-inventory'], 'room-1');
    });

    it('keeps Confirm disabled until a room is chosen when several rooms exist', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            ok: true,
            data: [
              { id: 'room-1', name: 'Pantry' },
              { id: 'room-2', name: 'Storage' },
            ],
          }),
      }) as never;
      const onConfirm = vi.fn();
      render(
        <ActionProposalCard
          proposal={inventoryProposal}
          onConfirm={onConfirm}
          onCancel={vi.fn()}
        />,
      );
      const room = await screen.findByRole('button', { name: 'Storage' });
      expect(screen.getByRole('button', { name: /confirm/i })).toBeDisabled();
      fireEvent.click(room);
      expect(screen.getByRole('button', { name: /confirm/i })).not.toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
      expect(onConfirm).toHaveBeenCalledWith(['add-inventory'], 'room-2');
    });
  });

  // An add staged without a room asks for one ON THE CARD. Argus used to ask in
  // prose and, when the option list didn't survive the tool-error sanitizer,
  // left the user reading "the available rooms are:" with nothing after it.
  describe('add-inventory room picker', () => {
    const roomless: WriteProposal = {
      tool: 'add-inventory',
      items: [{ name: 'Can Liners', quantity: 100, unit: 'box' }],
      roomId: null,
      roomName: null,
    };

    function mockRooms(rooms: { id: string; name: string }[]) {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: rooms }),
      }) as never;
    }

    it('holds Confirm until a room is tapped, then sends that room', async () => {
      mockRooms([
        { id: 'room-1', name: 'Pantry' },
        { id: 'room-2', name: 'Storage' },
      ]);
      const onConfirm = vi.fn();
      render(<ActionProposalCard proposal={roomless} onConfirm={onConfirm} onCancel={vi.fn()} />);
      const storage = await screen.findByRole('button', { name: 'Storage' });
      expect(screen.getByRole('button', { name: /confirm/i })).toBeDisabled();
      fireEvent.click(storage);
      expect(screen.getByRole('button', { name: /confirm/i })).not.toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
      expect(onConfirm).toHaveBeenCalledWith(undefined, 'room-2', undefined);
    });

    it('is one tap when the org has a single room — it auto-selects', async () => {
      mockRooms([{ id: 'room-1', name: 'Main Room' }]);
      const onConfirm = vi.fn();
      render(<ActionProposalCard proposal={roomless} onConfirm={onConfirm} onCancel={vi.fn()} />);
      await waitFor(() =>
        expect(screen.getByRole('button', { name: /confirm/i })).not.toBeDisabled(),
      );
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
      expect(onConfirm).toHaveBeenCalledWith(undefined, 'room-1', undefined);
    });

    it('does not ask again when the user already named the room', () => {
      const placed: WriteProposal = { ...roomless, roomId: 'room-7', roomName: 'Pantry' };
      render(<ActionProposalCard proposal={placed} onConfirm={vi.fn()} onCancel={vi.fn()} />);
      expect(screen.queryByText(/which room do these go in/i)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /confirm/i })).not.toBeDisabled();
    });

    it('keeps the picker out of a resolved card', () => {
      const receipt: Receipt = { kind: 'receipt', proposalRef: 'm-1', status: 'confirmed' };
      render(
        <ActionProposalCard
          proposal={roomless}
          receipt={receipt}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      expect(screen.queryByText(/which room do these go in/i)).not.toBeInTheDocument();
    });
  });

  // Editing a staged number in place. The model usually reads the intent right
  // and gets one number off; cancelling to retype the whole request is a poor
  // trade. The server re-validates every edit (lib/chat/proposal-edits.ts) —
  // these cover what the card sends and when it refuses to send at all.
  describe('editable quantities', () => {
    const adjust: WriteProposal = {
      tool: 'adjust-quantity',
      itemId: 'i-1',
      itemName: 'Nitrile Gloves',
      delta: -5,
      reason: 'used on shift',
    };
    const move: WriteProposal = {
      tool: 'move-stock',
      itemId: 'i-1',
      itemName: 'Nitrile Gloves',
      fromRoomName: 'Pantry',
      toRoomId: 'room-9',
      toRoomName: 'Storage',
      quantity: 12,
    };

    it('confirms with no edits when the user changes nothing', () => {
      const onConfirm = vi.fn();
      render(<ActionProposalCard proposal={adjust} onConfirm={onConfirm} onCancel={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
      expect(onConfirm).toHaveBeenCalledWith(undefined, null, undefined);
    });

    it('sends a corrected delta', () => {
      const onConfirm = vi.fn();
      render(<ActionProposalCard proposal={adjust} onConfirm={onConfirm} onCancel={vi.fn()} />);
      fireEvent.change(screen.getByLabelText('Change Nitrile Gloves by'), {
        target: { value: '-8' },
      });
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
      expect(onConfirm).toHaveBeenCalledWith(undefined, null, {
        tool: 'adjust-quantity',
        delta: -8,
      });
    });

    it('sends a corrected move quantity', () => {
      const onConfirm = vi.fn();
      render(<ActionProposalCard proposal={move} onConfirm={onConfirm} onCancel={vi.fn()} />);
      fireEvent.change(screen.getByLabelText('Units of Nitrile Gloves to move'), {
        target: { value: '6' },
      });
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
      expect(onConfirm).toHaveBeenCalledWith(undefined, null, {
        tool: 'move-stock',
        quantity: 6,
      });
    });

    it('holds Confirm while the field is mid-edit rather than submitting the staged number', () => {
      render(<ActionProposalCard proposal={move} onConfirm={vi.fn()} onCancel={vi.fn()} />);
      fireEvent.change(screen.getByLabelText('Units of Nitrile Gloves to move'), {
        target: { value: '' },
      });
      expect(screen.getByRole('button', { name: /confirm/i })).toBeDisabled();
    });

    it('holds Confirm on a zero delta, which would write a no-op ledger row', () => {
      render(<ActionProposalCard proposal={adjust} onConfirm={vi.fn()} onCancel={vi.fn()} />);
      fireEvent.change(screen.getByLabelText('Change Nitrile Gloves by'), {
        target: { value: '0' },
      });
      expect(screen.getByRole('button', { name: /confirm/i })).toBeDisabled();
    });

    it('sends every add-inventory line, including the untouched ones', () => {
      const onConfirm = vi.fn();
      const add: WriteProposal = {
        tool: 'add-inventory',
        roomId: 'room-1',
        roomName: 'Pantry',
        items: [
          { name: 'Bandages', quantity: 50, unit: 'box' },
          { name: 'Gauze', quantity: 20, unit: 'pack' },
        ],
      };
      render(<ActionProposalCard proposal={add} onConfirm={onConfirm} onCancel={vi.fn()} />);
      fireEvent.change(screen.getByLabelText('Quantity of Bandages'), { target: { value: '48' } });
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
      expect(onConfirm).toHaveBeenCalledWith(undefined, null, {
        tool: 'add-inventory',
        quantities: [48, 20],
      });
    });

    it('offers no field once the proposal is resolved — history is not editable', () => {
      render(
        <ActionProposalCard
          proposal={adjust}
          receipt={{ kind: 'receipt', proposalRef: 'm-1', status: 'confirmed' }}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      expect(screen.queryByLabelText('Change Nitrile Gloves by')).toBeNull();
    });

    // The server flags a receipt whose numbers the user corrected; a plain
    // "Confirmed" would hide that the applied figure was theirs, not the model's.
    it('says the confirmation carried the edits when the receipt is flagged', () => {
      render(
        <ActionProposalCard
          proposal={adjust}
          receipt={{ kind: 'receipt', proposalRef: 'm-1', status: 'confirmed', edited: true }}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      expect(screen.getByText('✓ Confirmed with your edits')).toBeInTheDocument();
    });

    // A title that baked in the staged quantity ("Move 12 …") contradicted the
    // field beneath it the moment the user typed 8. The body owns the number.
    it('keeps the move quantity out of the title and in the field while live', () => {
      render(<ActionProposalCard proposal={move} onConfirm={vi.fn()} onCancel={vi.fn()} />);
      expect(screen.getByRole('heading', { level: 5 })).toHaveTextContent(
        'Move Nitrile Gloves to Storage',
      );
      expect(screen.getByLabelText('Units of Nitrile Gloves to move')).toHaveValue(12);
    });

    it('renders the move quantity as plain text once resolved', () => {
      render(
        <ActionProposalCard
          proposal={move}
          receipt={{ kind: 'receipt', proposalRef: 'm-1', status: 'confirmed' }}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      expect(screen.getByRole('heading', { level: 5 })).toHaveTextContent(
        'Move Nitrile Gloves to Storage',
      );
      expect(screen.getByText('12 units')).toBeInTheDocument();
      expect(screen.queryByRole('spinbutton')).toBeNull();
    });

    it('leaves a proposal without a quantity untouched', () => {
      render(
        <ActionProposalCard
          proposal={{ tool: 'unsnooze-rec', recId: 'r-1', humanLabel: 'Bandages' }}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      expect(screen.queryByRole('spinbutton')).toBeNull();
    });
  });

  // The generic action envelope: the server keeps the action typed, the card
  // renders `display` and never dispatches on `kind`. Anything the user may
  // correct arrives in `numbers`; the confirm route re-applies it by key.
  describe('action envelope', () => {
    const invite: WriteProposal = {
      tool: 'action',
      kind: 'team.invite',
      display: {
        title: 'Invite sam@example.org',
        rows: [
          { label: 'Email', value: 'sam@example.org' },
          { label: 'Role', value: 'Staff — can view and count, not manage' },
        ],
      },
      payload: { email: 'sam@example.org', role: 'staff' },
    };
    // Exactly what lib/chat/actions/receiving-check-in.ts builds for a pending
    // delivery (see its own test): the quantity is the editable number, never
    // a row, so the card shows one figure under one label.
    const checkIn: WriteProposal = {
      tool: 'action',
      kind: 'receiving.check-in',
      display: {
        title: 'Check in Nitrile Gloves',
        rows: [
          { label: 'Item', value: 'Nitrile Gloves' },
          { label: 'Expected', value: '12' },
        ],
        consequence: 'Lands in the Receiving room to be placed.',
      },
      payload: { inventoryItemId: 'i-1', recommendationId: 'rec-1', quantity: 10 },
      numbers: [{ key: 'quantity', label: 'Quantity received', value: 10, min: 1 }],
    };

    it('renders the title, every row, and the consequence', () => {
      render(<ActionProposalCard proposal={checkIn} onConfirm={vi.fn()} onCancel={vi.fn()} />);
      expect(screen.getByRole('heading', { level: 5 })).toHaveTextContent(
        'Check in Nitrile Gloves',
      );
      expect(screen.getByText('Item')).toBeInTheDocument();
      expect(screen.getByText('Nitrile Gloves')).toBeInTheDocument();
      expect(screen.getByText('Expected')).toBeInTheDocument();
      expect(screen.getByText('12')).toBeInTheDocument();
      expect(screen.getByText('Lands in the Receiving room to be placed.')).toBeInTheDocument();
    });

    it('offers one field per number and sends the whole map on confirm', () => {
      const onConfirm = vi.fn();
      render(<ActionProposalCard proposal={checkIn} onConfirm={onConfirm} onCancel={vi.fn()} />);
      const fields = screen.getAllByRole('spinbutton');
      expect(fields).toHaveLength(1);
      expect(screen.getByLabelText('Quantity received')).toHaveValue(10);
      fireEvent.change(screen.getByLabelText('Quantity received'), { target: { value: '8' } });
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
      expect(onConfirm).toHaveBeenCalledWith(undefined, null, {
        tool: 'action',
        numbers: { quantity: 8 },
      });
    });

    // While live, a number is its field and nothing else: the staged value is
    // not also printed as text that would disagree the moment the user typed 8.
    it('shows an editable number only as its field while live', () => {
      render(<ActionProposalCard proposal={checkIn} onConfirm={vi.fn()} onCancel={vi.fn()} />);
      expect(screen.getAllByText('Quantity received')).toHaveLength(1);
      expect(screen.queryByText('10')).toBeNull();
      fireEvent.change(screen.getByLabelText('Quantity received'), { target: { value: '8' } });
      expect(screen.queryByText('10')).toBeNull();
      expect(screen.getByText('Expected')).toBeInTheDocument();
      expect(screen.getByText('12')).toBeInTheDocument();
    });

    const twoNumbers: WriteProposal = {
      ...checkIn,
      numbers: [
        { key: 'quantity', label: 'Quantity received', value: 10, min: 1 },
        { key: 'caseCount', label: 'Cases', value: 2, min: 0 },
      ],
    };

    it('sends every number, including the untouched ones', () => {
      const onConfirm = vi.fn();
      render(<ActionProposalCard proposal={twoNumbers} onConfirm={onConfirm} onCancel={vi.fn()} />);
      expect(screen.getAllByRole('spinbutton')).toHaveLength(2);
      fireEvent.change(screen.getByLabelText('Cases'), { target: { value: '3' } });
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
      expect(onConfirm).toHaveBeenCalledWith(undefined, null, {
        tool: 'action',
        numbers: { quantity: 10, caseCount: 3 },
      });
    });

    it('holds Confirm while any number is unusable, then releases it', () => {
      const onConfirm = vi.fn();
      render(<ActionProposalCard proposal={checkIn} onConfirm={onConfirm} onCancel={vi.fn()} />);
      const field = () => screen.getByLabelText('Quantity received');
      // Below the declared minimum: the server would refuse it, so the card does.
      fireEvent.change(field(), { target: { value: '0' } });
      expect(screen.getByRole('button', { name: /confirm/i })).toBeDisabled();
      fireEvent.change(field(), { target: { value: '' } });
      expect(screen.getByRole('button', { name: /confirm/i })).toBeDisabled();
      fireEvent.change(field(), { target: { value: '5' } });
      expect(screen.getByRole('button', { name: /confirm/i })).not.toBeDisabled();
    });

    it('confirms with no edits when the user changes nothing', () => {
      const onConfirm = vi.fn();
      render(<ActionProposalCard proposal={checkIn} onConfirm={onConfirm} onCancel={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
      expect(onConfirm).toHaveBeenCalledWith(undefined, null, undefined);
    });

    it('offers no field when the envelope declares no numbers', () => {
      render(<ActionProposalCard proposal={invite} onConfirm={vi.fn()} onCancel={vi.fn()} />);
      expect(screen.getByRole('heading', { level: 5 })).toHaveTextContent('Invite sam@example.org');
      expect(screen.getByText('Staff — can view and count, not manage')).toBeInTheDocument();
      expect(screen.queryByRole('spinbutton')).toBeNull();
      expect(screen.getByRole('button', { name: /confirm/i })).not.toBeDisabled();
    });

    // Once resolved the staged number renders once, read-only, under the
    // number's label. (The proposal is not rewritten on confirm — an edited value
    // is reported by the receipt sentence, and the pill says the edits were carried.)
    it('renders the numbers as plain text once confirmed, like any other tool', () => {
      render(
        <ActionProposalCard
          proposal={checkIn}
          receipt={{ kind: 'receipt', proposalRef: 'm-1', status: 'confirmed', edited: true }}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      expect(screen.queryByRole('spinbutton')).toBeNull();
      expect(screen.queryByRole('button', { name: /confirm/i })).toBeNull();
      expect(screen.getByText('Quantity received')).toBeInTheDocument();
      expect(screen.getByText('10')).toBeInTheDocument();
      expect(screen.getByText('Expected')).toBeInTheDocument();
      expect(screen.getByText('12')).toBeInTheDocument();
      expect(screen.getByText('✓ Confirmed with your edits')).toBeInTheDocument();
    });

    // An action's outcome lives in its receipt sentence — the checked-in count,
    // an invite's fallback link — so a confirmed envelope shows it on the pill.
    it('shows the receipt sentence on a confirmed action, noting edits', () => {
      const { unmount } = render(
        <ActionProposalCard
          proposal={checkIn}
          receipt={{ kind: 'receipt', proposalRef: 'm-1', status: 'confirmed' }}
          receiptText="✓ Checked in 8 × Nitrile Gloves into Receiving."
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      expect(
        screen.getByText('✓ Checked in 8 × Nitrile Gloves into Receiving.'),
      ).toBeInTheDocument();
      unmount();
      render(
        <ActionProposalCard
          proposal={checkIn}
          receipt={{ kind: 'receipt', proposalRef: 'm-1', status: 'confirmed', edited: true }}
          receiptText="✓ Checked in 8 × Nitrile Gloves into Receiving."
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      expect(
        screen.getByText('✓ Checked in 8 × Nitrile Gloves into Receiving. (with your edits)'),
      ).toHaveStyle({ color: 'var(--mint)' });
    });

    // A confirm that wrote nothing says so without a check mark
    // (lib/chat/actions/purchasing.ts). A green "✓ Confirmed with your edits"
    // in its place told the user the opposite: that their 8 was saved.
    it('shows a sentence without a check mark in a neutral look, never claiming the edits', () => {
      const sentence =
        'Someone already recorded Nitrile Gloves as bought (20) — nothing changed, and the 8 on this card was not saved.';
      render(
        <ActionProposalCard
          proposal={checkIn}
          receipt={{ kind: 'receipt', proposalRef: 'm-1', status: 'confirmed', edited: true }}
          receiptText={sentence}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      expect(screen.getByText(sentence)).not.toHaveStyle({ color: 'var(--mint)' });
      expect(screen.queryByText(/Confirmed/)).toBeNull();
      expect(screen.queryByText(/with your edits/)).toBeNull();
    });

    // The confirm route writes this placeholder before the action runs and
    // patches in the real sentence after; it is not an outcome to show.
    it('does not show the processing placeholder as the outcome', () => {
      render(
        <ActionProposalCard
          proposal={checkIn}
          receipt={{ kind: 'receipt', proposalRef: 'm-1', status: 'confirmed' }}
          receiptText="✓ Processing…"
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      expect(screen.getByText('✓ Confirmed')).toBeInTheDocument();
      expect(screen.queryByText(/Processing/)).toBeNull();
    });

    it('renders cancelled and failed receipts like any other tool', () => {
      const { unmount } = render(
        <ActionProposalCard
          proposal={invite}
          receipt={{ kind: 'receipt', proposalRef: 'm-1', status: 'cancelled' }}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      expect(screen.getByText('Cancelled')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /confirm/i })).toBeNull();
      unmount();
      render(
        <ActionProposalCard
          proposal={invite}
          receipt={{
            kind: 'receipt',
            proposalRef: 'm-1',
            status: 'failed',
            error: 'permission denied',
          }}
          onConfirm={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      expect(screen.getByText(/Failed — permission denied/)).toBeInTheDocument();
    });
  });
});
