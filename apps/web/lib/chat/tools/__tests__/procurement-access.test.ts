import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  PROCUREMENT_TOOLS,
  proposalRequiresProcurementAccess,
  requiresProcurementAccess,
} from '../procurement-access';
import { TOOLS } from '../index';
import { ACTIONS, ACTIONS_BY_KIND, type ActionDefinition } from '@/lib/chat/actions';
import {
  acceptReorderThreshold,
  listApprovedOrdersRead,
  listReorderProposalsRead,
  markRecPurchased,
  rejectReorderThreshold,
} from '@/lib/chat/actions/purchasing';
import { listRetailerConnectionsRead } from '@/lib/chat/actions/ordering';
import type { WriteProposal } from '@/lib/chat/types';

/** The registry action whose route calls requireRestockAccess, by its real name. */
const GATED_ACTION_TOOL = markRecPurchased.tool.name;

/**
 * A definition shaped exactly like a real registry entry, under a fixture kind.
 * The gate reads the tool name off whatever entry the kind resolves to, so the
 * fixture answers the same question the real one will once registered.
 */
function gatedAction(name: string): ActionDefinition {
  return {
    kind: 'fixture.procurement',
    tool: { name, description: 'fixture', inputSchema: z.object({}) },
    payloadSchema: z.object({}),
    build: () => Promise.reject(new Error('build must not run')),
    confirm: () => Promise.reject(new Error('confirm must not run')),
  };
}

const envelope = (kind: string): WriteProposal => ({
  tool: 'action',
  kind,
  display: { title: 'fixture', rows: [] },
  payload: {},
});

describe('requiresProcurementAccess', () => {
  it('gates the procurement tools and nothing else', () => {
    expect(requiresProcurementAccess('accept-rec')).toBe(true);
    expect(requiresProcurementAccess('find-savings')).toBe(true);
    expect(requiresProcurementAccess('add-inventory')).toBe(false);
    expect(requiresProcurementAccess('invite-teammate')).toBe(false);
  });

  it('answers from the exported list, so the guard below iterates the real one', () => {
    for (const name of PROCUREMENT_TOOLS) expect(requiresProcurementAccess(name)).toBe(true);
  });

  // Gate parity, the rule the whole file serves: a tool is gated exactly when
  // the route behind it is. POST /api/recommendations/[id]/mark-purchased calls
  // requireRestockAccess, so recording a purchase through Argus must refuse the
  // same people — and the par-threshold routes beside it call nothing, so their
  // tools must not.
  it('gates mark-rec-purchased, whose route calls requireRestockAccess, and not the par-threshold pair', () => {
    expect(requiresProcurementAccess(GATED_ACTION_TOOL)).toBe(true);
    expect(requiresProcurementAccess(acceptReorderThreshold.tool.name)).toBe(false);
    expect(requiresProcurementAccess(rejectReorderThreshold.tool.name)).toBe(false);
  });

  // A grounding read and the action it grounds share one gate. list-approved-
  // orders is the ONLY id source for mark-rec-purchased and serves the rows of
  // the gated Orders tab; leaving it open would show a staff member a list of
  // approved orders and then refuse every action on it. The par-threshold read
  // grounds ungated actions, so it stays open with them.
  it('gates each read on the same line as the action it grounds', () => {
    expect(requiresProcurementAccess(listApprovedOrdersRead.tool.name)).toBe(
      requiresProcurementAccess(markRecPurchased.tool.name),
    );
    expect(requiresProcurementAccess(listApprovedOrdersRead.tool.name)).toBe(true);
    expect(requiresProcurementAccess(listReorderProposalsRead.tool.name)).toBe(
      requiresProcurementAccess(acceptReorderThreshold.tool.name),
    );
    expect(requiresProcurementAccess(listReorderProposalsRead.tool.name)).toBe(false);
  });

  // GET /api/ordering/connections has no env gate and no role gate, so the read
  // mirroring it carries none either. It REPORTS the Restock gate instead (see
  // lib/chat/actions/__tests__/ordering.test.ts) — refusing it would leave
  // "can we order from Amazon?" with no answer at all.
  it('leaves the retailer-connections read ungated, as its route is', () => {
    expect(requiresProcurementAccess(listRetailerConnectionsRead.tool.name)).toBe(false);
  });

  // The literal an action envelope carries in `tool`. If it were ever added to
  // the list, EVERY registry action would inherit the Restock allowlist —
  // renaming rooms would start refusing people. The gate must resolve the real
  // tool name instead, which is what proposalRequiresProcurementAccess does.
  it("does not gate the envelope literal 'action'", () => {
    expect(requiresProcurementAccess('action')).toBe(false);
  });

  // A listed name that no longer matches a real tool gates nothing, silently. A
  // rename is exactly how a live gate goes missing without a failing test, so
  // EVERY entry — bespoke and registry alike — must resolve to a tool that exists.
  it('names a real tool for every entry in the list', () => {
    const known = new Set(TOOLS.map((t) => t.name));
    const unresolved = PROCUREMENT_TOOLS.filter((name) => !known.has(name));
    expect(unresolved, 'gated names that match no tool gate nothing').toEqual([]);
  });
});

describe('proposalRequiresProcurementAccess', () => {
  it('reads a bespoke proposal by its own tool name', () => {
    const snooze: WriteProposal = {
      tool: 'snooze-rec',
      recId: 'r-1',
      humanLabel: 'Bandages',
      until: '2026-12-01T00:00:00Z',
    };
    const move: WriteProposal = {
      tool: 'move-stock',
      itemId: 'i-1',
      itemName: 'Gloves',
      fromRoomName: 'Kitchen',
      toRoomId: 'b',
      toRoomName: 'Pantry',
      quantity: 2,
    };
    expect(proposalRequiresProcurementAccess(snooze, undefined)).toBe(true);
    expect(proposalRequiresProcurementAccess(move, undefined)).toBe(false);
  });

  // The hole this function exists to close: an envelope proposal's `tool` is the
  // literal 'action', so gating on it alone let a procurement action through.
  it('resolves an envelope proposal to its registry entry’s tool name', () => {
    expect(
      proposalRequiresProcurementAccess(
        envelope('fixture.procurement'),
        gatedAction(GATED_ACTION_TOOL),
      ),
    ).toBe(true);
  });

  // The real definition, not a fixture: what the confirm route will resolve
  // `recommendation.mark-purchased` to once it is registered.
  it('gates the real mark-rec-purchased definition at confirm', () => {
    expect(
      proposalRequiresProcurementAccess(envelope(markRecPurchased.kind), markRecPurchased),
    ).toBe(true);
  });

  it('leaves a registry action whose route has no procurement gate alone', () => {
    const invite = ACTIONS_BY_KIND['team.invite'];
    expect(invite).toBeDefined();
    expect(proposalRequiresProcurementAccess(envelope('team.invite'), invite)).toBe(false);
  });

  // An unknown kind resolves to no entry. The confirm route 400s on that before
  // it asks, but the answer must not be "gated" either way.
  it('returns false when the kind resolves to no action', () => {
    expect(proposalRequiresProcurementAccess(envelope('org.delete'), undefined)).toBe(false);
  });

  it('agrees with the tool-name rule for every registered action', () => {
    for (const action of ACTIONS) {
      expect(proposalRequiresProcurementAccess(envelope(action.kind), action)).toBe(
        requiresProcurementAccess(action.tool.name),
      );
    }
  });
});
