import type { FileAction, UserRole, WriteProposal } from '@procuremate/shared-types';

export type ArgusProposalRow = Readonly<{
  label: string;
  value: string;
}>;

export type ArgusProposalPresentation = Readonly<{
  rows: readonly ArgusProposalRow[];
  title: string;
}>;

export const FILE_ACTION_LABELS: Readonly<Record<FileAction, string>> = {
  'create-invoice': 'Create invoice',
  'save-receipt': 'Save receipt',
  'add-inventory': 'Add to inventory',
  ignore: 'Ignore — keep as context',
};

const allFileActions = Object.keys(FILE_ACTION_LABELS) as FileAction[];

export function proposalPresentation(proposal: WriteProposal): ArgusProposalPresentation {
  switch (proposal.tool) {
    case 'action':
      // The server already wrote the card; the consequence joins the rows the
      // same way a note does elsewhere, so ONE renderer covers every action.
      return {
        title: proposal.display.title,
        rows:
          proposal.display.consequence === undefined ||
          proposal.display.consequence.trim().length === 0
            ? proposal.display.rows
            : [...proposal.display.rows, { label: 'Then', value: proposal.display.consequence }],
      };
    case 'add-inventory':
      return {
        title: `Add ${proposal.items.length} item${proposal.items.length === 1 ? '' : 's'}${proposal.roomName === null ? '' : ` to ${proposal.roomName}`}`,
        rows: proposal.items.map((item) => ({
          label: item.name,
          value: `${formatNumber(item.quantity)} ${item.unit}`,
        })),
      };
    case 'remember':
      return { title: 'Remember this', rows: [{ label: 'Note', value: proposal.content }] };
    case 'forget':
      return { title: 'Forget this note', rows: [{ label: 'Note', value: proposal.content }] };
    case 'adjust-quantity':
      return {
        title: `Adjust ${proposal.itemName}`,
        rows: [
          { label: 'Change', value: signedNumber(proposal.delta) },
          { label: 'Reason', value: proposal.reason },
        ],
      };
    case 'soft-remove-item':
      return {
        title: `Remove ${proposal.itemName}`,
        rows: [{ label: 'Reason', value: proposal.reason }],
      };
    case 'move-stock':
      return {
        title: `Move ${proposal.itemName}`,
        rows: [
          { label: 'Route', value: `${proposal.fromRoomName} → ${proposal.toRoomName}` },
          { label: 'Quantity', value: formatNumber(proposal.quantity) },
        ],
      };
    case 'snooze-rec':
      return {
        title: `Snooze ${proposal.humanLabel}`,
        rows: [{ label: 'Until', value: formatDate(proposal.until) }],
      };
    case 'unsnooze-rec':
      return {
        title: `Wake up ${proposal.humanLabel}`,
        rows: [{ label: 'Effect', value: 'Returns to active immediately' }],
      };
    case 'dismiss-rec':
      return {
        title: `Dismiss ${proposal.humanLabel}`,
        rows:
          proposal.note === undefined || proposal.note.trim().length === 0
            ? []
            : [{ label: 'Note', value: proposal.note }],
      };
    case 'accept-rec':
      return {
        title: `Accept ${proposal.humanLabel}`,
        rows: acceptRecommendationRows(proposal),
      };
    case 'set-optimization-mode':
      return {
        title: 'Set purchasing preference',
        rows: [{ label: 'New preference', value: optimizationModeLabel(proposal.newMode) }],
      };
    case 'confirm-invoice':
      return {
        title: `Confirm ${proposal.lines.length} invoice line${proposal.lines.length === 1 ? '' : 's'} from ${proposal.vendorName}`,
        rows: invoiceRows(proposal.lines),
      };
    case 'add-vendor':
      return {
        title: `Add ${proposal.name} as a vendor`,
        rows: [
          ...(proposal.website === undefined
            ? []
            : [{ label: 'Website', value: proposal.website }]),
          ...(proposal.tier === undefined
            ? []
            : [{ label: 'Tier', value: vendorTierLabel(proposal.tier) }]),
          ...(proposal.notes === undefined || proposal.notes.trim().length === 0
            ? []
            : [{ label: 'Notes', value: proposal.notes }]),
        ],
      };
    case 'remove-vendor':
      return {
        title: `Remove ${proposal.vendorName} as a vendor`,
        rows: [
          {
            label: 'Effect',
            value: `This removes ${proposal.vendorName} from this workspace`,
          },
        ],
      };
    case 'edit-inventory':
      return {
        title: `Edit ${proposal.itemName}`,
        rows: editInventoryRows(proposal.diff),
      };
    case 'find-savings':
      return proposal.scope === 'item'
        ? {
            title: `Find savings for ${proposal.itemName}`,
            rows: [{ label: 'Research', value: 'Runs a live vendor price search' }],
          }
        : {
            title: 'Find savings across inventory',
            rows: [
              {
                label: 'Research',
                value: `Searches ${proposal.eligibleCount} item${proposal.eligibleCount === 1 ? '' : 's'} for lower prices`,
              },
            ],
          };
    case 'file-intake':
      return {
        title:
          proposal.summary.vendorName === undefined
            ? 'Attached file'
            : `${proposal.summary.vendorName}${proposal.summary.total == null ? '' : ` · ${formatCurrency(proposal.summary.total)}`}`,
        rows: [
          { label: 'Detected', value: capitalize(proposal.detected) },
          ...(proposal.summary.lineItemCount === undefined
            ? []
            : [{ label: 'Items found', value: String(proposal.summary.lineItemCount) }]),
          ...(proposal.summary.date === undefined
            ? []
            : [{ label: 'Date', value: proposal.summary.date }]),
        ],
      };
  }
}

/**
 * The rows of a card that can no longer be edited. An action's numbers join its
 * rows here — a builder never repeats them among `display.rows`, and while the
 * card was live they were fields — so the resolved card still shows every figure,
 * ahead of the consequence when there is one.
 */
export function resolvedProposalRows(proposal: WriteProposal): readonly ArgusProposalRow[] {
  const { rows } = proposalPresentation(proposal);
  if (proposal.tool !== 'action' || proposal.numbers === undefined || proposal.numbers.length === 0)
    return rows;
  const consequenceRows = proposal.display.consequence?.trim() ? 1 : 0;
  return [
    ...rows.slice(0, rows.length - consequenceRows),
    ...proposal.numbers.map((number) => ({
      label: number.label,
      value: formatNumber(number.value),
    })),
    ...rows.slice(rows.length - consequenceRows),
  ];
}

export function isProposalStructurallyActionable(proposal: WriteProposal): boolean {
  switch (proposal.tool) {
    case 'action':
      return proposal.kind.trim().length > 0 && proposal.display.title.trim().length > 0;
    case 'add-inventory':
      return proposal.items.length > 0;
    case 'remember':
      return proposal.content.trim().length > 0;
    case 'adjust-quantity':
      return Number.isInteger(proposal.delta) && proposal.delta !== 0;
    case 'move-stock':
      return Number.isInteger(proposal.quantity) && proposal.quantity > 0;
    case 'confirm-invoice':
      return (
        proposal.lines.length > 0 &&
        proposal.lines.every((line) => Number.isInteger(line.quantity) && line.quantity > 0)
      );
    case 'edit-inventory':
      return Object.keys(proposal.diff).length > 0;
    case 'find-savings':
      return proposal.scope === 'item' || proposal.eligibleCount > 0;
    case 'file-intake':
      return availableFileActions(proposal).length > 0;
    case 'forget':
    case 'soft-remove-item':
    case 'snooze-rec':
    case 'unsnooze-rec':
    case 'dismiss-rec':
    case 'accept-rec':
    case 'set-optimization-mode':
    case 'add-vendor':
    case 'remove-vendor':
      return true;
  }
}

export function availableFileActions(
  proposal: Extract<WriteProposal, { tool: 'file-intake' }>,
): FileAction[] {
  const hasItems = fileIntakeItemCount(proposal) > 0;
  return proposal.available.filter(
    (action, index) =>
      proposal.available.indexOf(action) === index && (action !== 'add-inventory' || hasItems),
  );
}

export function isProposalAllowedForRole(proposal: WriteProposal, role: UserRole): boolean {
  if (role !== 'staff') return true;
  switch (proposal.tool) {
    // An action's role and capability gate live in the server registry and are
    // enforced when the card is built and again at confirm; the phone cannot
    // know them from the envelope, so it lets the confirm through and shows the
    // server's 'permission denied' receipt if it was refused.
    case 'action':
      return true;
    case 'snooze-rec':
    case 'unsnooze-rec':
    case 'dismiss-rec':
    case 'accept-rec':
    case 'set-optimization-mode':
    case 'add-vendor':
    case 'remove-vendor':
    case 'find-savings':
      return false;
    case 'add-inventory':
    case 'remember':
    case 'forget':
    case 'adjust-quantity':
    case 'soft-remove-item':
    case 'move-stock':
    case 'confirm-invoice':
    case 'edit-inventory':
    case 'file-intake':
      return true;
  }
}

export function normalizeFileSelection(
  selected: readonly FileAction[],
  available: readonly FileAction[] = allFileActions,
): FileAction[] {
  const allowed = new Set(available);
  const allowedSelection = selected.filter((action) => allowed.has(action));
  const filtered = allowedSelection.filter(
    (action, index) => allowedSelection.indexOf(action) === index,
  );
  if (filtered.includes('ignore')) return ['ignore'];

  let normalized = filtered;
  if (normalized.includes('create-invoice') && normalized.includes('save-receipt')) {
    const lastDocumentAction = [...allowedSelection]
      .reverse()
      .find((action) => action === 'create-invoice' || action === 'save-receipt');
    normalized = normalized.filter(
      (action) =>
        (action !== 'create-invoice' && action !== 'save-receipt') || action === lastDocumentAction,
    );
  }
  if (normalized.includes('save-receipt')) {
    normalized = normalized.filter((action) => action !== 'add-inventory');
  }
  return normalized;
}

export function chooseFileAction(
  current: readonly FileAction[],
  action: FileAction,
  available: readonly FileAction[],
): FileAction[] {
  if (!available.includes(action)) return normalizeFileSelection(current, available);
  if (action === 'ignore') return ['ignore'];

  const withoutIgnore = current.filter((candidate) => candidate !== 'ignore');
  if (action === 'add-inventory') {
    if (withoutIgnore.includes(action)) {
      const withoutAction = withoutIgnore.filter((candidate) => candidate !== action);
      return normalizeFileSelection(
        withoutAction.length === 0 ? withoutIgnore : withoutAction,
        available,
      );
    }
    return normalizeFileSelection([...withoutIgnore, action], available);
  }

  const withoutDocumentKind = withoutIgnore.filter(
    (candidate) => candidate !== 'create-invoice' && candidate !== 'save-receipt',
  );
  return normalizeFileSelection([...withoutDocumentKind, action], available);
}

export function fileSelectionAppliesInventory(selected: readonly FileAction[]): boolean {
  const normalized = normalizeFileSelection(selected);
  return normalized.includes('save-receipt') || normalized.includes('add-inventory');
}

export function fileSelectionNeedsRoom(
  proposal: Extract<WriteProposal, { tool: 'file-intake' }>,
  selected: readonly FileAction[],
): boolean {
  return fileIntakeItemCount(proposal) > 0 && fileSelectionAppliesInventory(selected);
}

function fileIntakeItemCount(proposal: Extract<WriteProposal, { tool: 'file-intake' }>): number {
  return proposal.summary.items?.length ?? proposal.lines?.length ?? 0;
}

function acceptRecommendationRows(
  proposal: Extract<WriteProposal, { tool: 'accept-rec' }>,
): ArgusProposalRow[] {
  const rows: ArgusProposalRow[] = [];
  if (proposal.note !== undefined && proposal.note.trim().length > 0) {
    rows.push({ label: 'Note', value: proposal.note });
  }
  if (proposal.suggestedVendor !== null && proposal.suggestedVendor !== proposal.currentVendor) {
    rows.push({
      label: 'Primary vendor',
      value:
        proposal.currentVendor === null
          ? `Set ${proposal.suggestedVendor}`
          : `${proposal.currentVendor} → ${proposal.suggestedVendor}`,
    });
  }
  return rows;
}

function invoiceRows(
  lines: Extract<WriteProposal, { tool: 'confirm-invoice' }>['lines'],
): ArgusProposalRow[] {
  const shown = lines.slice(0, 6).map((line) => ({
    label: line.displayName,
    value: `+${formatNumber(line.quantity)}`,
  }));
  const remaining = lines.length - shown.length;
  return remaining > 0 ? [...shown, { label: 'More lines', value: `+${remaining}` }] : shown;
}

function editInventoryRows(
  diff: Extract<WriteProposal, { tool: 'edit-inventory' }>['diff'],
): ArgusProposalRow[] {
  const labels: Readonly<Record<keyof typeof diff, string>> = {
    displayName: 'Name',
    category: 'Category',
    unit: 'Unit',
    reorderPoint: 'Target level',
    primaryVendor: 'Primary vendor',
  };
  return Object.entries(diff).map(([key, change]) => ({
    label: labels[key as keyof typeof diff],
    value: `${formatChangeValue(change.from)} → ${formatChangeValue(change.to)}`,
  }));
}

function optimizationModeLabel(mode: 'smart' | 'cheapest' | 'consolidated'): string {
  switch (mode) {
    case 'smart':
      return 'Balance cost and speed';
    case 'cheapest':
      return 'Lowest price';
    case 'consolidated':
      return 'Fewest vendors';
  }
}

function vendorTierLabel(tier: 1 | 2 | 3): string {
  switch (tier) {
    case 1:
      return 'National distributor';
    case 2:
      return 'Regional or specialist';
    case 3:
      return 'Marketplace';
  }
}

function formatDate(value: string): string {
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) return value;
  return new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
    year: 'numeric',
  }).format(timestamp);
}

function formatChangeValue(value: string | number | null): string {
  return value === null || value === '' ? 'Not set' : String(value);
}

function signedNumber(value: number): string {
  return value > 0 ? `+${formatNumber(value)}` : formatNumber(value);
}

function formatNumber(value: number): string {
  return String(value);
}

function formatCurrency(value: number): string {
  return new Intl.NumberFormat('en-US', { currency: 'USD', style: 'currency' }).format(value);
}

function capitalize(value: string): string {
  return `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`;
}
