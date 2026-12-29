/**
 * Editing the numbers on a staged proposal before confirming it.
 *
 * Without this, a wrong quantity meant Cancel and retype the whole request —
 * the model had understood the intent perfectly and got one number off. The card
 * now lets the user correct that number in place.
 *
 * The client is never trusted with the result. It sends only the numbers; this
 * module re-applies them onto the SERVER's copy of the staged proposal and
 * re-validates, so a tampered payload can at worst change a quantity that the
 * confirm route then re-checks against live stock. Everything identifying — item
 * ids, room ids, the reason string — comes from the persisted proposal and can
 * never be overridden from the wire.
 *
 * Pure; the confirm route layers the IO-dependent checks (e.g. re-resolving a
 * move against current on-hand) on top.
 */
import type { ChatProposalEdits, WriteProposal } from './types';

/** The numbers a user may correct, tagged with the tool they belong to. */
export type ProposalEdits = ChatProposalEdits;

export type ApplyResult =
  { ok: true; proposal: WriteProposal; changed: boolean } | { ok: false; reason: string };

/** Tools whose card exposes an editable number. */
export function isEditable(proposal: WriteProposal): boolean {
  if (proposal.tool === 'action') return (proposal.numbers?.length ?? 0) > 0;
  return (
    proposal.tool === 'adjust-quantity' ||
    proposal.tool === 'move-stock' ||
    proposal.tool === 'add-inventory'
  );
}

const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n);

/**
 * Apply `edits` to `proposal`, returning a NEW proposal. Rejects rather than
 * silently coercing: a rejected edit surfaces to the user as a failed confirm,
 * which is honest, whereas a coerced one would quietly write a number nobody
 * chose.
 */
export function applyProposalEdits(
  proposal: WriteProposal,
  edits: ProposalEdits | undefined,
): ApplyResult {
  if (!edits) return { ok: true, proposal, changed: false };
  if (!isEditable(proposal)) {
    return { ok: false, reason: 'invalid input: this action has nothing to edit' };
  }

  // Each branch requires BOTH sides to name the same tool, so an edit authored
  // against a different action falls through to the rejection at the end rather
  // than being applied to the wrong proposal. (An earlier revision also checked
  // `edits.tool !== proposal.tool` up front; a mutation test showed removing it
  // changed no behaviour, because the fallthrough already covers it. One
  // rejection path, not two.)
  if (proposal.tool === 'adjust-quantity' && edits.tool === 'adjust-quantity') {
    if (!isInt(edits.delta)) {
      return { ok: false, reason: 'invalid input: the change must be a whole number' };
    }
    if (edits.delta === 0) {
      return { ok: false, reason: 'invalid input: a change of zero would do nothing' };
    }
    return {
      ok: true,
      proposal: { ...proposal, delta: edits.delta },
      changed: edits.delta !== proposal.delta,
    };
  }

  if (proposal.tool === 'move-stock' && edits.tool === 'move-stock') {
    if (!isInt(edits.quantity) || edits.quantity < 1) {
      return { ok: false, reason: 'invalid input: move at least one whole unit' };
    }
    return {
      ok: true,
      proposal: { ...proposal, quantity: edits.quantity },
      changed: edits.quantity !== proposal.quantity,
    };
  }

  if (proposal.tool === 'add-inventory' && edits.tool === 'add-inventory') {
    const { quantities } = edits;
    if (!Array.isArray(quantities) || quantities.length !== proposal.items.length) {
      return { ok: false, reason: 'invalid input: that list no longer matches the staged items' };
    }
    if (!quantities.every((q) => isInt(q) && q >= 0)) {
      return { ok: false, reason: 'invalid input: quantities must be whole numbers, zero or more' };
    }
    const items = proposal.items.map((item, i) => ({ ...item, quantity: quantities[i]! }));
    return {
      ok: true,
      proposal: { ...proposal, items },
      changed: items.some((item, i) => item.quantity !== proposal.items[i]!.quantity),
    };
  }

  if (proposal.tool === 'action' && edits.tool === 'action') {
    // Only the numbers the envelope declared may change, and each overrides the
    // payload field it names — the action's own schema re-validates the result
    // at confirm, so an out-of-range value fails there rather than writing.
    const declared = new Map((proposal.numbers ?? []).map((n) => [n.key, n]));
    const keys = Object.keys(edits.numbers);
    if (keys.length === 0 || keys.some((k) => !declared.has(k))) {
      return { ok: false, reason: 'invalid input: that edit does not match the staged action' };
    }
    for (const k of keys) {
      const n = declared.get(k)!;
      const v = edits.numbers[k];
      if (!isInt(v) || (n.min !== undefined && v < n.min)) {
        return {
          ok: false,
          reason: `invalid input: ${n.label} must be a whole number${n.min !== undefined ? ` of at least ${n.min}` : ''}`,
        };
      }
    }
    const numbers = (proposal.numbers ?? []).map((n) =>
      n.key in edits.numbers ? { ...n, value: edits.numbers[n.key]! } : n,
    );
    return {
      ok: true,
      proposal: { ...proposal, payload: { ...proposal.payload, ...edits.numbers }, numbers },
      changed: numbers.some((n, i) => n.value !== proposal.numbers![i]!.value),
    };
  }

  // Reached when the edit names a different tool than the staged proposal —
  // i.e. the client is out of sync with the row.
  return { ok: false, reason: 'invalid input: that edit does not match the staged action' };
}
