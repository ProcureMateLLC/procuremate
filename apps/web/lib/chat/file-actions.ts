import type { FileAction as FA } from '@/lib/chat/types';

export function normalizeSelection(selected: FA[]): FA[] {
  if (selected.includes('ignore')) return ['ignore'];
  const set = new Set(selected);
  if (set.has('create-invoice') && set.has('save-receipt')) {
    const last = [...selected]
      .reverse()
      .find((a) => a === 'create-invoice' || a === 'save-receipt');
    if (last === 'save-receipt') set.delete('create-invoice');
    else set.delete('save-receipt');
  }
  if (set.has('save-receipt')) set.delete('add-inventory');
  return [...set];
}

/**
 * Resolve the new selection when the user clicks action `a` on the file-intake
 * card. A click means "I want this action" — not a raw bit-toggle. The old
 * toggle stranded the user: clicking the pre-selected suggestion turned it OFF
 * (emptying the selection so Confirm greyed out), and `ignore`'s dominance in
 * normalizeSelection made it impossible to switch back off `ignore`. The result
 * is the "have to click a bunch of times" feel.
 *
 * Rules (then run through normalizeSelection so XOR/exclusivity still hold):
 *  - `ignore` is exclusive — it clears everything else.
 *  - any productive action supersedes a pending `ignore`.
 *  - `create-invoice` / `save-receipt` are the mutually-exclusive doc kind:
 *    picking one drops the other; re-clicking the chosen one keeps it.
 *  - `add-inventory` is a combinable add-on you can toggle, but never down to
 *    an empty selection (re-clicking the only chosen action leaves it on).
 */
export function chooseAction(current: FA[], a: FA): FA[] {
  if (a === 'ignore') return ['ignore'];
  // A productive click always clears a previously-chosen "ignore".
  const base = current.filter((x) => x !== 'ignore');
  if (a === 'add-inventory') {
    if (base.includes('add-inventory')) {
      const without = base.filter((x) => x !== 'add-inventory');
      // Don't strand the user on an empty selection — if add-inventory is the
      // only thing chosen, a click keeps it on rather than disabling Confirm.
      return normalizeSelection(without.length ? without : base);
    }
    return normalizeSelection([...base, 'add-inventory']);
  }
  // create-invoice | save-receipt — the exclusive doc kind. Drop the sibling
  // kind and select this one (re-clicking the current kind is a no-op, not a
  // toggle-off, so the selection never empties).
  const next = base.filter((x) => x !== 'create-invoice' && x !== 'save-receipt');
  return normalizeSelection([...next, a]);
}

export interface ExecutionPlan {
  writeInvoiceKind: 'invoice' | 'receipt' | null;
  applyInventory: boolean;
}

/**
 * Every capability a file-intake confirm must hold, given what the user chose.
 *
 * file-intake declares a single capability (`invoice.confirm`), but confirming
 * it can reach `confirmAddInventory` — so the declared gate alone would let a
 * user with `invoice.confirm` and no `inventory.create` stock items through an
 * attachment. The requirement therefore follows the EXECUTION PLAN, not the raw
 * selection: `save-receipt` applies inventory implicitly (see
 * `executableActions`) and `normalizeSelection` strips a sibling
 * `add-inventory`, so reading the selection literally would miss that write.
 *
 * `invoice.confirm` stays unconditional — it is the tool's declared gate, and
 * dropping it for ignore-only confirms would loosen today's behaviour, which is
 * not this function's job.
 */
export function requiredFileIntakeCapabilities(selected: FA[]): string[] {
  const caps = ['invoice.confirm'];
  if (executableActions(selected).applyInventory) caps.push('inventory.create');
  return caps;
}

export function executableActions(selected: FA[]): ExecutionPlan {
  const set = new Set(normalizeSelection(selected));
  if (set.has('ignore') || set.size === 0) {
    return { writeInvoiceKind: null, applyInventory: false };
  }
  return {
    writeInvoiceKind: set.has('save-receipt')
      ? 'receipt'
      : set.has('create-invoice')
        ? 'invoice'
        : null,
    applyInventory: set.has('save-receipt') || set.has('add-inventory'),
  };
}
