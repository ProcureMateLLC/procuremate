import { describe, expect, it } from 'vitest';
import { buildMobileToday } from '../today';

const generatedAt = '2026-07-28T12:00:00.000Z';

describe('buildMobileToday', () => {
  it('orders action cards by operational priority', () => {
    const result = buildMobileToday({
      review: 2,
      move: 1,
      request: 4,
      receiving: 2,
      buy: 3,
      recount: 2,
      rooms: [
        {
          id: 'room-1',
          name: 'Main stockroom',
          buildingName: 'Main',
          criticalCount: 3,
          attentionCount: 4,
        },
      ],
      generatedAt,
    });

    expect(result.cards.map((card) => card.kind)).toEqual([
      'review',
      'move',
      'request',
      'receiving',
      'buy',
      'recount',
    ]);
    expect(result.rooms).toEqual([
      {
        id: 'room-1',
        name: 'Main stockroom',
        buildingName: 'Main',
        criticalCount: 3,
        attentionCount: 4,
      },
    ]);
    expect(result.cards[1]).toMatchObject({
      tone: 'violet',
      destination: { screen: 'buy', filter: 'move' },
    });
    expect(result.cards[2]).toMatchObject({
      tone: 'neutral',
      destination: { screen: 'requests' },
    });
    expect(result.cards[3]).toMatchObject({
      title: '2 items in the Receiving queue',
      tone: 'neutral',
      destination: { screen: 'receiving' },
    });
    expect(result.cards[5]).toEqual({
      id: 'recount',
      kind: 'recount',
      count: 2,
      title: '2 rooms need a count',
      detail: 'Confirm what is on the shelves before it drifts.',
      tone: 'neutral',
      destination: { screen: 'recount' },
    });
    expect(result.cards.every((card) => !('href' in card))).toBe(true);
  });

  it('asks for a count in the singular when one room is suggested', () => {
    const result = buildMobileToday({
      review: 0,
      move: 0,
      request: 0,
      receiving: 0,
      buy: 0,
      recount: 1,
      rooms: [],
      generatedAt,
    });

    expect(result.cards).toEqual([
      expect.objectContaining({ kind: 'recount', count: 1, title: '1 room needs a count' }),
    ]);
  });

  it('returns no cards for a fully handled organization', () => {
    expect(
      buildMobileToday({
        review: 0,
        move: 0,
        request: 0,
        receiving: 0,
        buy: 0,
        recount: 0,
        rooms: [],
        generatedAt,
      }).cards,
    ).toEqual([]);
  });
});
