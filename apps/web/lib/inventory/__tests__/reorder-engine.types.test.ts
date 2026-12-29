import { describe, it, expectTypeOf } from 'vitest';
import type {
  ItemVerdict,
  ProductRoomRecord,
  RebalanceMove,
  ReorderDecision,
  RoomBreakdown,
  RoomStock,
} from '../reorder-engine';

/**
 * Compile-time guards on the engine's exported shapes.
 *
 * The engine feeds five surfaces — the Buy board, the Move tab, the dashboard's
 * "Room issues" card, Room detail, and the Inventory status pill. Renaming or
 * dropping a field on any of these types is caught today only where a consumer
 * happens to read it, so a field can be removed and the failure surfaces as a
 * wrong badge in production rather than a red build.
 *
 * These assertions are erased at runtime — `expectTypeOf` compiles to nothing.
 * They bite because `apps/web/tsconfig.json` includes every `.ts` file and
 * excludes only `node_modules`, so `npm run typecheck` covers this file, and
 * typecheck is part of `Web (lint, typecheck, build)` — a REQUIRED check. A
 * mismatch therefore fails CI before it reaches a consumer, which is the point.
 *
 * No new dependency: `expectTypeOf` ships with vitest, which is already here.
 *
 * Scope, deliberately: these pin the CONTRACT — field names, types, and the
 * discriminated-union variants — not behavior. Behavior lives in
 * `reorder-engine.test.ts`. Keep it that way; a type test that starts asserting
 * values is just a slower unit test.
 */
describe('reorder engine type contract', () => {
  it('ItemVerdict is exactly the three verdicts the pills render', () => {
    // Widening this (adding a fourth verdict) breaks the exhaustive switches in
    // the surfaces that render it; narrowing it silently drops a state.
    expectTypeOf<ItemVerdict>().toEqualTypeOf<'restock' | 'move' | 'ok'>();
  });

  it('RoomStock keeps itemId optional and the rest required', () => {
    expectTypeOf<RoomStock>().toEqualTypeOf<{
      roomId: string;
      roomName: string;
      onhand: number;
      par: number;
      itemId?: string;
    }>();
  });

  it('RoomBreakdown adds derived short/surplus as required numbers', () => {
    // Both are floored at zero by `withShortSurplus`. Making either optional
    // would let a caller construct a breakdown the engine can't reason about.
    expectTypeOf<RoomBreakdown>().toExtend<{ short: number; surplus: number }>();
    expectTypeOf<RoomBreakdown>().toExtend<RoomStock>();
  });

  it('RebalanceMove carries both ends of the transfer', () => {
    expectTypeOf<RebalanceMove>().toEqualTypeOf<{
      fromRoomId: string;
      fromRoomName: string;
      fromItemId?: string;
      toRoomId: string;
      toRoomName: string;
      quantity: number;
    }>();
  });

  it('ProductRoomRecord requires parExplicit', () => {
    // Required, not optional, and #474 is why: an absent value reads as
    // "assumed", so a producer that forgot it had Argus tell users their pars
    // were unset when they were not. Optionality here is a correctness bug, so
    // it is pinned as a type.
    expectTypeOf<ProductRoomRecord>().toExtend<{ parExplicit: boolean }>();
    expectTypeOf<ProductRoomRecord['parExplicit']>().toEqualTypeOf<boolean>();
    expectTypeOf<ProductRoomRecord>().toExtend<RoomStock>();
  });

  it('ReorderDecision discriminates on action, and each variant carries its payload', () => {
    // The union is what lets consumers switch exhaustively. If `buy` ever loses
    // `buyQty`, the Buy board silently renders a card with no quantity.
    expectTypeOf<ReorderDecision['action']>().toEqualTypeOf<'ok' | 'buy' | 'move'>();

    type Buy = Extract<ReorderDecision, { action: 'buy' }>;
    type Move = Extract<ReorderDecision, { action: 'move' }>;
    expectTypeOf<Buy['buyQty']>().toEqualTypeOf<number>();
    expectTypeOf<Move['moves']>().toEqualTypeOf<RebalanceMove[]>();

    // Every variant carries the shared base, so a consumer can read these
    // without narrowing first.
    expectTypeOf<ReorderDecision>().toExtend<{
      productKey: string;
      locOnhand: number;
      locPar: number;
      rooms: RoomBreakdown[];
    }>();
  });
});
