import type {
  MobileActionKind,
  MobileHomeRoom,
  MobileToday,
  MobileTodayCard,
} from '@procuremate/shared-types';

export interface MobileTodayInput {
  review: number;
  move: number;
  request: number;
  receiving: number;
  buy: number;
  /** Rooms the recount plan suggests counting — `countSuggestedRecountRooms`, never a second rule. */
  recount: number;
  rooms: MobileHomeRoom[];
  generatedAt: string;
}

type MobileTodayActionKind = MobileActionKind;

// The recount nudge comes last: a calm "when you have a moment" after the
// cards that need money or a decision.
const MOBILE_TODAY_ACTION_ORDER = [
  'review',
  'move',
  'request',
  'receiving',
  'buy',
  'recount',
] as const satisfies readonly MobileTodayActionKind[];

const definitions: Record<
  MobileTodayActionKind,
  Omit<MobileTodayCard, 'id' | 'kind' | 'count' | 'title'>
> = {
  review: {
    detail: 'Check these before counts change.',
    tone: 'warn',
    destination: { screen: 'track', filter: 'needs_review' },
  },
  move: {
    detail: 'Use stock you already have.',
    tone: 'violet',
    destination: { screen: 'buy', filter: 'move' },
  },
  request: {
    detail: 'Open requests are waiting for a decision or delivery.',
    tone: 'neutral',
    destination: { screen: 'requests' },
  },
  receiving: {
    detail: 'See deliveries waiting for check-in and stock staged in Receiving.',
    tone: 'neutral',
    destination: { screen: 'receiving' },
  },
  buy: {
    detail: 'These items are short across the building.',
    tone: 'err',
    destination: { screen: 'buy', filter: 'buy' },
  },
  recount: {
    detail: 'Confirm what is on the shelves before it drifts.',
    tone: 'neutral',
    destination: { screen: 'recount' },
  },
};

function title(kind: MobileTodayActionKind, count: number): string {
  switch (kind) {
    case 'review':
      return `${count} ${count === 1 ? 'detection needs' : 'detections need'} review`;
    case 'move':
      return `${count} internal ${count === 1 ? 'move' : 'moves'}`;
    case 'request':
      return `${count} open ${count === 1 ? 'request' : 'requests'}`;
    case 'receiving':
      return `${count} ${count === 1 ? 'item' : 'items'} in the Receiving queue`;
    case 'buy':
      return `${count} ${count === 1 ? 'item' : 'items'} to buy`;
    case 'recount':
      return `${count} ${count === 1 ? 'room needs' : 'rooms need'} a count`;
  }
}

export function buildMobileToday(input: MobileTodayInput): MobileToday {
  const cards = MOBILE_TODAY_ACTION_ORDER.flatMap((kind): MobileTodayCard[] => {
    const count = input[kind];
    if (count <= 0) return [];
    return [{ id: kind, kind, count, title: title(kind, count), ...definitions[kind] }];
  });
  return {
    generatedAt: input.generatedAt,
    cards,
    rooms: input.rooms,
  };
}
