/**
 * The questions each page seeds Argus with.
 *
 * One module for every surface, rather than a per-domain file, because these
 * share a single hard constraint that is easy to break in isolation: **every
 * prompt here must map to a tool Argus actually has**. A chip that asks
 * something no tool can answer produces a confident-sounding non-answer, which
 * is worse than no chip.
 *
 * The test asserts that the tools these prompts rely on still EXIST — it cannot
 * prove a given sentence routes to a given tool, because that is the model's
 * call at answer time. So the mapping in each function's doc comment is the
 * real contract: check it by hand when adding a prompt.
 *
 * Pure and Supabase-free: pages pass data they already loaded, and Argus's own
 * tools resolve the rest at answer time. No ids are threaded through — the
 * prompts read like something a person would type, so the model grounds them
 * the same way it grounds a typed question.
 *
 * (Previously `lib/inventory/argus-prompts.ts`, which covered only the item
 * page. Consolidated here when the other surfaces gained the same affordance,
 * so there is one place to check the tool-coverage rule.)
 */

export interface SeededPrompt {
  /** Chip text. Short — it sits in a row, not a paragraph. */
  label: string;
  /** The message sent to Argus verbatim. */
  prompt: string;
}

// ── Inventory: one item ─────────────────────────────────────────────────────

export interface ItemOverviewInput {
  name: string;
  room: string | null;
}

/** Open-ended "what's going on with this item" question for the page header. */
export function buildItemOverviewPrompt({ name, room }: ItemOverviewInput): string {
  const where = room ? ` in ${room}` : '';
  return `Tell me about ${name}${where} — current stock, how fast it's being used, and what I should do next.`;
}

export interface RecommendationInput {
  name: string;
  room: string | null;
  recQty: number;
  vendor: string | null;
}

/** "Explain the reorder recommendation" question for the Argus rec-card. */
export function buildRecommendationPrompt({
  name,
  room,
  recQty,
  vendor,
}: RecommendationInput): string {
  const where = room ? ` in ${room}` : '';
  const unit = recQty === 1 ? 'unit' : 'units';
  const why = vendor ? `Why ${recQty} ${unit}, and why ${vendor}?` : `Why ${recQty} ${unit}?`;
  return `Explain your reorder recommendation for ${name}${where}. ${why} Should I buy now or move stock from a sibling room instead?`;
}

/**
 * The item page's chip row. Each maps to a real tool: should-i-buy,
 * item-prices, and timeline-activity filtered by item.
 */
export function itemPagePrompts(name: string): SeededPrompt[] {
  return [
    { label: 'Should I buy this now?', prompt: `Should I buy ${name} today, or wait?` },
    { label: 'Where is it cheapest?', prompt: `Where is ${name} cheapest right now?` },
    { label: "Who's been using it?", prompt: `Who has taken or moved ${name} recently?` },
  ];
}

// ── Inventory: the list ─────────────────────────────────────────────────────

/**
 * Deliberately NOT scoped to the selected building. `list-low-stock` reports
 * facility-wide and takes no building argument, so "what's low in Building A"
 * would be a question Argus cannot honour — it would either answer facility-wide
 * while sounding building-scoped, or hedge. Ask what the tools can answer.
 */
export function inventoryListPrompts(): SeededPrompt[] {
  return [
    { label: 'What needs attention?', prompt: 'What needs attention right now?' },
    {
      label: 'Move instead of buying?',
      prompt: 'What can I move between rooms instead of buying?',
    },
    { label: 'Where can we save?', prompt: "What's our biggest savings opportunity?" },
  ];
}

// ── Locations ───────────────────────────────────────────────────────────────

/**
 * One room. `items-in-location`, `rebalance-check` and `timeline-activity` all
 * fuzzy-match a room name, so passing the name is enough — and on a miss they
 * return the available rooms, which Argus relays.
 */
export function roomPagePrompts(roomName: string): SeededPrompt[] {
  return [
    { label: "What's short here?", prompt: `What's short in ${roomName}?` },
    { label: "What's in this room?", prompt: `What's in ${roomName}?` },
    {
      label: 'What arrived this week?',
      prompt: `What came into ${roomName} in the last 7 days, and who brought it?`,
    },
  ];
}
