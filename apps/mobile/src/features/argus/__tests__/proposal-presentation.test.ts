import type { FileAction, WriteProposal } from '@procuremate/shared-types';

import {
  chooseFileAction,
  fileSelectionAppliesInventory,
  fileSelectionNeedsRoom,
  isProposalAllowedForRole,
  isProposalStructurallyActionable,
  normalizeFileSelection,
  proposalPresentation,
  resolvedProposalRows,
} from '../proposal-presentation';

const actionProposal: Extract<WriteProposal, { tool: 'action' }> = {
  tool: 'action',
  kind: 'receiving.check-in',
  display: {
    title: 'Check in Gloves',
    rows: [{ label: 'Item', value: 'Gloves' }],
    consequence: 'Lands in the Receiving room to be placed',
  },
  payload: { inventoryItemId: 'item-1', quantity: 12 },
  numbers: [{ key: 'quantity', label: 'Quantity', value: 12, min: 1 }],
};

const fileProposal: Extract<WriteProposal, { tool: 'file-intake' }> = {
  tool: 'file-intake',
  attachment: { path: 'org/o/receipt.jpg', mime: 'image/jpeg', name: 'receipt.jpg' },
  detected: 'receipt',
  summary: {
    vendorName: 'Acme Supply',
    total: 42.5,
    lineItemCount: 2,
    items: [{ name: 'Gloves', quantity: 3, unit: 'box' }],
  },
  lines: null,
  available: ['create-invoice', 'save-receipt', 'add-inventory', 'ignore'],
  suggested: ['save-receipt'],
};

describe('Argus proposal presentation', () => {
  it.each([
    [
      {
        tool: 'add-inventory',
        items: [{ name: 'Bandages', quantity: 8, unit: 'box' }],
        roomId: 'room-1',
        roomName: 'Clinic',
      },
      'Add 1 item to Clinic',
      ['Bandages', '8 box'],
    ],
    [
      { tool: 'remember', content: 'Clinic is closed Fridays' },
      'Remember this',
      ['Clinic is closed Fridays'],
    ],
    [
      { tool: 'forget', memoryId: 'memory-1', content: 'Clinic is closed Fridays' },
      'Forget this note',
      ['Clinic is closed Fridays'],
    ],
    [
      {
        tool: 'adjust-quantity',
        itemId: 'item-1',
        itemName: 'Bandages',
        delta: -3,
        reason: 'Used during rounds',
      },
      'Adjust Bandages',
      ['Change', '-3', 'Used during rounds'],
    ],
    [
      { tool: 'soft-remove-item', itemId: 'item-1', itemName: 'Old stock', reason: 'Expired' },
      'Remove Old stock',
      ['Reason', 'Expired'],
    ],
    [
      {
        tool: 'move-stock',
        itemId: 'item-1',
        itemName: 'Gloves',
        fromRoomName: 'Stockroom',
        toRoomId: 'room-2',
        toRoomName: 'Clinic',
        quantity: 4,
      },
      'Move Gloves',
      ['Route', 'Stockroom → Clinic', 'Quantity', '4'],
    ],
    [
      {
        tool: 'snooze-rec',
        recId: 'rec-1',
        humanLabel: 'Switch glove vendor',
        until: '2026-08-20T00:00:00.000Z',
      },
      'Snooze Switch glove vendor',
      ['Until', 'Aug 20, 2026'],
    ],
    [
      { tool: 'unsnooze-rec', recId: 'rec-1', humanLabel: 'Switch glove vendor' },
      'Wake up Switch glove vendor',
      ['Returns to active immediately'],
    ],
    [
      {
        tool: 'dismiss-rec',
        recId: 'rec-1',
        humanLabel: 'Switch glove vendor',
        note: 'Not reliable',
      },
      'Dismiss Switch glove vendor',
      ['Note', 'Not reliable'],
    ],
    [
      {
        tool: 'accept-rec',
        recId: 'rec-1',
        humanLabel: 'Switch glove vendor',
        suggestedVendor: 'Medline',
        currentVendor: 'Acme',
        itemId: 'item-1',
      },
      'Accept Switch glove vendor',
      ['Primary vendor', 'Acme → Medline'],
    ],
    [
      { tool: 'set-optimization-mode', newMode: 'consolidated' },
      'Set purchasing preference',
      ['New preference', 'Fewest vendors'],
    ],
    [
      {
        tool: 'confirm-invoice',
        invoiceId: 'invoice-1',
        vendorName: 'Acme',
        lines: [{ inventoryItemId: 'item-1', displayName: 'Gloves', quantity: 6, unitPrice: 4.5 }],
      },
      'Confirm 1 invoice line from Acme',
      ['Gloves', '+6'],
    ],
    [
      { tool: 'add-vendor', name: 'Sysco', website: 'https://sysco.example', tier: 1 },
      'Add Sysco as a vendor',
      ['Website', 'https://sysco.example', 'Tier', 'National distributor'],
    ],
    [
      { tool: 'remove-vendor', vendorId: 'vendor-1', vendorName: 'Sysco' },
      'Remove Sysco as a vendor',
      ['This removes Sysco from this workspace'],
    ],
    [
      {
        tool: 'edit-inventory',
        itemId: 'item-1',
        itemName: 'Water',
        diff: { displayName: { from: 'Water', to: 'Bottled water' } },
      },
      'Edit Water',
      ['Name', 'Water → Bottled water'],
    ],
    [
      { tool: 'find-savings', scope: 'item', itemId: 'item-1', itemName: 'Gloves' },
      'Find savings for Gloves',
      ['Runs a live vendor price search'],
    ],
    [
      { tool: 'find-savings', scope: 'bulk', eligibleCount: 5 },
      'Find savings across inventory',
      ['Searches 5 items for lower prices'],
    ],
    [fileProposal, 'Acme Supply · $42.50', ['Detected', 'Receipt', 'Items found', '2']],
    [
      actionProposal,
      'Check in Gloves',
      ['Item', 'Gloves', 'Then', 'Lands in the Receiving room to be placed'],
    ],
  ] satisfies readonly (readonly [WriteProposal, string, readonly string[]])[])(
    'presents $tool with an action-specific title and detail',
    (proposal, expectedTitle, expectedText) => {
      const presentation = proposalPresentation(proposal);

      expect(presentation.title).toBe(expectedTitle);
      const visibleText = presentation.rows.flatMap(({ label, value }) => [label, value]);
      for (const text of expectedText) expect(visibleText).toContain(text);
    },
  );

  it('renders an action envelope verbatim, adding the consequence only when the server wrote one', () => {
    const { display, ...rest } = actionProposal;
    expect(
      proposalPresentation({ ...rest, display: { ...display, consequence: undefined } }),
    ).toEqual({ title: 'Check in Gloves', rows: display.rows });
    expect(
      proposalPresentation({ ...rest, display: { ...display, consequence: '  ' } }).rows,
    ).toEqual(display.rows);
    expect(proposalPresentation(actionProposal).rows).toEqual([
      ...display.rows,
      { label: 'Then', value: 'Lands in the Receiving room to be placed' },
    ]);
  });

  // A builder never repeats a number among its rows (it is a field while live),
  // so the resolved card puts each number back as a row, ahead of the consequence.
  it('rejoins an action envelope’s numbers to its rows once resolved', () => {
    expect(resolvedProposalRows(actionProposal)).toEqual([
      { label: 'Item', value: 'Gloves' },
      { label: 'Quantity', value: '12' },
      { label: 'Then', value: 'Lands in the Receiving room to be placed' },
    ]);
    const { display, ...rest } = actionProposal;
    expect(
      resolvedProposalRows({ ...rest, display: { ...display, consequence: undefined } }),
    ).toEqual([
      { label: 'Item', value: 'Gloves' },
      { label: 'Quantity', value: '12' },
    ]);
    expect(resolvedProposalRows({ ...actionProposal, numbers: undefined })).toEqual(
      proposalPresentation(actionProposal).rows,
    );
  });

  it('marks an action envelope actionable on its title and kind alone', () => {
    expect(isProposalStructurallyActionable(actionProposal)).toBe(true);
    expect(isProposalStructurallyActionable({ ...actionProposal, numbers: undefined })).toBe(true);
    expect(isProposalStructurallyActionable({ ...actionProposal, kind: ' ' })).toBe(false);
    expect(
      isProposalStructurallyActionable({
        ...actionProposal,
        display: { ...actionProposal.display, title: ' ' },
      }),
    ).toBe(false);
  });

  it('leaves an action envelope confirmable for every role, deferring the gate to the server', () => {
    expect(isProposalAllowedForRole(actionProposal, 'staff')).toBe(true);
    expect(isProposalAllowedForRole(actionProposal, 'manager')).toBe(true);
    expect(isProposalAllowedForRole(actionProposal, 'owner')).toBe(true);
  });

  it.each([
    {
      tool: 'add-inventory',
      items: [],
      roomId: null,
      roomName: null,
    },
    {
      tool: 'remember',
      content: '   ',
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
      tool: 'confirm-invoice',
      invoiceId: 'invoice-1',
      vendorName: 'Acme',
      lines: [{ inventoryItemId: 'item-1', displayName: 'Bandages', quantity: 0, unitPrice: 4 }],
    },
    {
      tool: 'edit-inventory',
      itemId: 'item-1',
      itemName: 'Bandages',
      diff: {},
    },
    { tool: 'find-savings', scope: 'bulk', eligibleCount: 0 },
    { ...fileProposal, available: [], suggested: [] },
    {
      ...fileProposal,
      summary: { lineItemCount: 0, items: [] },
      lines: null,
      available: ['add-inventory'],
      suggested: ['add-inventory'],
    },
  ] satisfies readonly WriteProposal[])(
    'marks structurally empty $tool history as display-only',
    (proposal) => {
      expect(isProposalStructurallyActionable(proposal)).toBe(false);
    },
  );

  it.each([
    'snooze-rec',
    'unsnooze-rec',
    'dismiss-rec',
    'accept-rec',
    'set-optimization-mode',
    'add-vendor',
    'remove-vendor',
    'find-savings',
  ] as const)('keeps the admin-only %s action unavailable to staff', (tool) => {
    const proposal = proposalForAdminTool(tool);
    expect(isProposalAllowedForRole(proposal, 'staff')).toBe(false);
    expect(isProposalAllowedForRole(proposal, 'manager')).toBe(true);
    expect(isProposalAllowedForRole(proposal, 'owner')).toBe(true);
  });

  it('keeps day-to-day inventory and invoice actions available to staff', () => {
    expect(
      isProposalAllowedForRole(
        {
          tool: 'adjust-quantity',
          itemId: 'item-1',
          itemName: 'Bandages',
          delta: -1,
          reason: 'Used',
        },
        'staff',
      ),
    ).toBe(true);
    expect(isProposalAllowedForRole(fileProposal, 'staff')).toBe(true);
  });
});

describe('historical file-intake selection', () => {
  it('filters unavailable and duplicate persisted suggestions before showing them selected', () => {
    expect(
      normalizeFileSelection(
        ['save-receipt', 'save-receipt', 'add-inventory', 'create-invoice', 'ignore'],
        ['save-receipt', 'ignore'],
      ),
    ).toEqual(['ignore']);
    expect(normalizeFileSelection(['add-inventory'], ['ignore'])).toEqual([]);
  });

  it('uses the last persisted document choice even when that choice is a duplicate', () => {
    expect(
      normalizeFileSelection(
        ['create-invoice', 'save-receipt', 'create-invoice'],
        ['create-invoice', 'save-receipt'],
      ),
    ).toEqual(['create-invoice']);
  });

  it('makes document kind exclusive, makes ignore exclusive, and never toggles the last action off', () => {
    const available: FileAction[] = ['create-invoice', 'save-receipt', 'add-inventory', 'ignore'];
    expect(
      chooseFileAction(['create-invoice', 'add-inventory'], 'save-receipt', available),
    ).toEqual(['save-receipt']);
    expect(chooseFileAction(['save-receipt'], 'ignore', available)).toEqual(['ignore']);
    expect(chooseFileAction(['ignore'], 'add-inventory', available)).toEqual(['add-inventory']);
    expect(chooseFileAction(['add-inventory'], 'add-inventory', available)).toEqual([
      'add-inventory',
    ]);
  });

  it('treats save-receipt as an inventory write and requires a room only when detected items exist', () => {
    expect(fileSelectionAppliesInventory(['save-receipt'])).toBe(true);
    expect(fileSelectionNeedsRoom(fileProposal, ['save-receipt'])).toBe(true);
    expect(
      fileSelectionNeedsRoom(
        { ...fileProposal, summary: { lineItemCount: 0, items: [] }, lines: null },
        ['save-receipt'],
      ),
    ).toBe(false);
    expect(fileSelectionNeedsRoom(fileProposal, ['create-invoice'])).toBe(false);
  });
});

function proposalForAdminTool(
  tool:
    | 'snooze-rec'
    | 'unsnooze-rec'
    | 'dismiss-rec'
    | 'accept-rec'
    | 'set-optimization-mode'
    | 'add-vendor'
    | 'remove-vendor'
    | 'find-savings',
): WriteProposal {
  switch (tool) {
    case 'snooze-rec':
      return { tool, recId: 'rec-1', humanLabel: 'Gloves', until: '2026-09-01T00:00:00Z' };
    case 'unsnooze-rec':
      return { tool, recId: 'rec-1', humanLabel: 'Gloves' };
    case 'dismiss-rec':
      return { tool, recId: 'rec-1', humanLabel: 'Gloves' };
    case 'accept-rec':
      return {
        tool,
        recId: 'rec-1',
        humanLabel: 'Gloves',
        suggestedVendor: 'Medline',
        currentVendor: null,
        itemId: 'item-1',
      };
    case 'set-optimization-mode':
      return { tool, newMode: 'smart' };
    case 'add-vendor':
      return { tool, name: 'Medline' };
    case 'remove-vendor':
      return { tool, vendorId: 'vendor-1', vendorName: 'Medline' };
    case 'find-savings':
      return { tool, scope: 'bulk', eligibleCount: 2 };
  }
}
