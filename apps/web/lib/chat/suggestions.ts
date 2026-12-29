/**
 * Next-action chips, derived from engine output.
 *
 * The system prompt already tells Argus to close with one concrete next action,
 * but it says so in prose — the user has to read it and then type it back. That
 * half-implements the product's "never leave the user at a dead end" rule.
 *
 * Two things this deliberately is NOT:
 *
 *  - It does not parse the model's answer. Prose is not a contract, and a chip
 *    that mis-parses would offer an action the engine never recommended.
 *  - It does not ask the model for a structured suggestion. That costs an extra
 *    iteration and tokens on every turn, for something already decided.
 *
 * Instead the loop hands each read's result here as it comes back, we extract a
 * small typed SIGNAL, and the chips are computed from those. The buy/move call
 * is therefore never re-derived — it is read straight off `decideReorder`'s
 * output, which is what CLAUDE.md requires of any surface showing that verdict.
 *
 * Pure and Supabase-free.
 */

import { CHAT_PRODUCT_PATHS } from '@procuremate/shared-types';
import type { FollowUp, FollowUpDestination } from '@procuremate/shared-types';

export type { FollowUp } from '@procuremate/shared-types';

/** A fact worth acting on, lifted out of one tool result. */
export type ToolSignal =
  | { kind: 'move'; product: string; from: string; to: string; quantity: number }
  | { kind: 'buy'; product: string; quantity: number }
  | { kind: 'restock-count'; products: number }
  | { kind: 'movable-count'; products: number }
  | { kind: 'savings'; total: number; count: number }
  | { kind: 'no-par' }
  | { kind: 'open'; label: string; prompt: string; destination: FollowUpDestination };

/** Chips beyond this are noise — the rule is one obvious next step, not a menu. */
export const MAX_SUGGESTIONS = 3;

// ── narrowing helpers ───────────────────────────────────────────────────────
// Tool payloads arrive as `unknown` and originate in a DB read, so every access
// is guarded: a shape surprise must mean "no chips", never a thrown turn.
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;

/** Signals carried by one tool's result. Empty for tools with no follow-up. */
export function signalsFor(tool: string, data: unknown): ToolSignal[] {
  if (!isRecord(data)) return [];
  switch (tool) {
    case 'find-feature':
      return featureSignals(data);
    case 'search-inventory':
      return itemSignals(data);
    case 'rebalance-check':
      return rebalanceSignals(data);
    case 'list-low-stock':
      return lowStockSignals(data);
    case 'savings-summary':
      return savingsSignals(data);
    default:
      return [];
  }
}

function featureSignals(data: Record<string, unknown>): ToolSignal[] {
  if (data.matched !== true || !isRecord(data.feature)) return [];
  const title = str(data.feature.title);
  const destination = followUpDestination(data.feature.destination);
  if (!title || !destination) return [];
  return [
    {
      kind: 'open',
      label: `Open ${title}`,
      prompt: `Open ${title}`,
      destination,
    },
  ];
}

function itemSignals(data: Record<string, unknown>): ToolSignal[] {
  const first = Array.isArray(data.items) ? data.items.find(isRecord) : null;
  const itemId = first ? str(first.id) : null;
  const title = first ? str(first.display_name) : null;
  if (!itemId || !title || !UUID.test(itemId)) return [];
  return [
    {
      kind: 'open',
      label: `Open ${title}`,
      prompt: `Show me ${title}`,
      destination: { kind: 'item', itemId },
    },
  ];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PRODUCT_PATHS = new Set<string>(CHAT_PRODUCT_PATHS);

function followUpDestination(value: unknown): FollowUpDestination | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'item') {
    const itemId = str(value.itemId);
    return itemId && UUID.test(itemId) ? { kind: 'item', itemId } : null;
  }
  if (
    value.kind !== 'product' ||
    typeof value.path !== 'string' ||
    !PRODUCT_PATHS.has(value.path) ||
    !isRecord(value.mobile)
  ) {
    return null;
  }
  // The destination originated in the typed server catalog. The wire parser on
  // mobile validates the nested native/handoff payload again before use.
  return value as unknown as FollowUpDestination;
}

function rebalanceSignals(data: Record<string, unknown>): ToolSignal[] {
  if (data.matched !== true) return [];
  const product = str(data.productName);
  const decisions = Array.isArray(data.decisions) ? data.decisions : [];
  if (!product) return [];

  // A BUY anywhere outranks a move elsewhere. `decideAllReorders` returns one
  // decision per (building, product) and never pulls surplus across buildings,
  // so if any building is net short that stock genuinely must be purchased —
  // which is why `combineVerdicts` rolls up restock > move. An earlier revision
  // scanned for a move FIRST, so a product that Building A had to buy while
  // Building B could rebalance produced a "Move …" chip while the Inventory
  // pill and Buy board both said restock: two surfaces disagreeing about one
  // product, which is exactly what CLAUDE.md forbids.
  for (const d of decisions) {
    if (!isRecord(d) || d.action !== 'buy') continue;
    const quantity = num(d.buyQty);
    if (quantity !== null && quantity > 0) return [{ kind: 'buy', product, quantity }];
  }
  // No building needs a purchase — a transfer covers it, so offer the move.
  for (const d of decisions) {
    if (!isRecord(d)) continue;
    if (d.action === 'move') {
      const moves = Array.isArray(d.moves) ? d.moves : [];
      const first = moves.find(isRecord);
      const from = first ? str(first.from) : null;
      const to = first ? str(first.to) : null;
      const quantity = first ? num(first.quantity) : null;
      if (from && to && quantity !== null && quantity > 0) {
        return [{ kind: 'move', product, from, to, quantity }];
      }
    }
  }
  return [];
}

function lowStockSignals(data: Record<string, unknown>): ToolSignal[] {
  const summary = isRecord(data.summary) ? data.summary : null;
  if (!summary) return [];
  const out: ToolSignal[] = [];
  const buy = num(summary.buy) ?? 0;
  const move = num(summary.move) ?? 0;
  if (buy > 0) out.push({ kind: 'restock-count', products: buy });
  if (move > 0) out.push({ kind: 'movable-count', products: move });
  // No par configured anywhere is the single highest-value fix available, and
  // the reason the other numbers look arbitrary — surface it above the rest.
  const withPar = num(data.stockRowsWithPar);
  const total = num(data.stockRowsTotal);
  if (withPar === 0 && total !== null && total > 0) out.push({ kind: 'no-par' });
  return out;
}

function savingsSignals(data: Record<string, unknown>): ToolSignal[] {
  const total = num(data.totalAnnualSavings) ?? 0;
  const count = num(data.recCount) ?? 0;
  return total > 0 && count > 0 ? [{ kind: 'savings', total, count }] : [];
}

// ── chips ───────────────────────────────────────────────────────────────────

/**
 * Rank order encodes the product's priorities: move before buy (a transfer is
 * free), unset pars before either (every other number depends on them), then
 * the broader lists.
 */
const RANK: Record<ToolSignal['kind'], number> = {
  move: 0,
  'no-par': 1,
  buy: 2,
  'restock-count': 3,
  savings: 4,
  'movable-count': 5,
  open: 0,
};

function chipFor(signal: ToolSignal): FollowUp | null {
  switch (signal.kind) {
    case 'open':
      return {
        label: signal.label,
        prompt: signal.prompt,
        destination: signal.destination,
      };
    case 'move':
      return {
        // The label stays short for the chip; the prompt is the full sentence a
        // person would type, so the model has everything it needs to stage the
        // transfer without a follow-up question.
        label: `Move ${signal.quantity} to ${signal.to}`,
        prompt: `Move ${signal.quantity} ${signal.product} from ${signal.from} to ${signal.to}`,
        tone: 'move',
      };
    case 'buy':
      return {
        label: `Order ${signal.quantity} ${signal.product}`,
        prompt: `What are my options for ordering ${signal.quantity} ${signal.product}?`,
      };
    case 'no-par':
      return {
        label: 'Set target levels',
        prompt: "Help me set target levels for the items that don't have one yet",
      };
    case 'restock-count':
      return { label: 'See what to order', prompt: 'What should we order this week?' };
    case 'savings':
      return {
        label: 'Show the biggest savings',
        prompt: "What's our biggest savings opportunity?",
      };
    case 'movable-count':
      // Covered by the specific `move` chip when one exists; on its own it is
      // too vague to be a next ACTION, so it earns no chip.
      return null;
  }
}

/** The chips for a finished turn, best first, de-duplicated, capped. */
export function deriveSuggestions(signals: readonly ToolSignal[]): FollowUp[] {
  const ranked = [...signals].sort((a, b) => RANK[a.kind] - RANK[b.kind]);
  const out: FollowUp[] = [];
  const seen = new Set<string>();
  for (const signal of ranked) {
    const chip = chipFor(signal);
    if (!chip || seen.has(chip.prompt)) continue;
    seen.add(chip.prompt);
    out.push(chip);
    if (out.length === MAX_SUGGESTIONS) break;
  }
  return out;
}
