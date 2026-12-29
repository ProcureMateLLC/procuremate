import type {
  MobileReviewAddOffer,
  MobileReviewChange,
  MobileReviewItem,
  MobileReviewUnitSwitch,
} from '@procuremate/shared-types';

import {
  ambiguousReviewItem,
  questionReviewItem,
  reviewItem,
  webcamReviewItem,
} from '../../../test/tracking-fixtures';
import {
  addActionLabel,
  addBody,
  addChangeLabel,
  addCountQuestion,
  addedNotice,
  addNote,
  addUnitWord,
  changeLabel,
  confidenceLabel,
  isAlreadyReviewed,
  rejectBody,
  reviewOffering,
  unitSwitchQuestion,
} from '../presentation';

const change = reviewItem.changes[0]!;
const webcamChange = webcamReviewItem.changes[0]!;
const questionChange = questionReviewItem.changes[0]!;

function withChange(item: MobileReviewItem, overrides: Partial<MobileReviewChange>) {
  const first = item.changes[0]!;
  return { ...first, ...overrides };
}

describe('changeLabel', () => {
  it('reads a removal as taken and an addition with a plus', () => {
    expect(changeLabel(change)).toBe('2 Gloves taken');
    expect(changeLabel(webcamChange)).toBe('+3 Gloves');
  });

  it('trusts the stated direction over the sign when both exist', () => {
    expect(changeLabel(withChange(reviewItem, { quantity: 2, direction: 'remove' }))).toBe(
      '2 Gloves taken',
    );
  });

  it('asks which way it went when the direction is unknown', () => {
    expect(changeLabel(questionChange)).toBe('2 Unidentified item — taken or added?');
  });

  it('never shows a bare zero', () => {
    expect(changeLabel(withChange(reviewItem, { quantity: 0, direction: null }))).toBe(
      'Gloves — how many?',
    );
  });

  it('asks how many when the product and movement direction are already known', () => {
    expect(changeLabel(withChange(reviewItem, { quantity: 0, direction: 'remove' }))).toBe(
      'Gloves — how many?',
    );
  });
});

describe('confidenceLabel', () => {
  it.each([
    [0.95, 'Very sure', 'healthy'],
    [0.82, 'Fairly sure', 'review'],
    [0.4, 'Not sure', 'low'],
    [0, 'Needs your answer', 'neutral'],
  ] as const)('%s reads as %s', (confidence, label, kind) => {
    expect(confidenceLabel(confidence)).toEqual({ label, kind });
  });
});

describe('rejectBody', () => {
  it('is the bare reject action', () => {
    expect(rejectBody()).toEqual({ action: 'reject' });
  });
});

describe('reviewOffering', () => {
  it('offers only nothing changed when the record carries issues', () => {
    expect(reviewOffering({ ...reviewItem, issues: ['Camera moved rooms'] })).toBe('issues');
  });

  it('offers the changes otherwise, even when none can apply yet', () => {
    expect(reviewOffering(reviewItem)).toBe('changes');
    expect(reviewOffering(ambiguousReviewItem)).toBe('changes');
    expect(
      reviewOffering({
        ...reviewItem,
        changes: [withChange(reviewItem, { willApply: false, needsItemChoice: false })],
      }),
    ).toBe('changes');
  });
});

describe('isAlreadyReviewed', () => {
  it('is true only for the 409 that means someone else settled the record', () => {
    expect(
      isAlreadyReviewed({
        kind: 'conflict',
        status: 409,
        message: 'Already reviewed',
        code: 'already_reviewed',
      }),
    ).toBe(true);
  });

  it.each([
    [
      'an RPC refusal',
      { kind: 'conflict', status: 409, message: 'Removal exceeds', code: 'conflict' },
    ],
    ['a codeless conflict', { kind: 'conflict', status: 409, message: 'Conflict' }],
    ['a forbidden', { kind: 'forbidden', status: 403, message: 'No', code: 'already_reviewed' }],
    ['a plain error', new Error('already_reviewed')],
    ['nothing', undefined],
  ])('is false for %s', (_label, problem) => {
    expect(isAlreadyReviewed(problem)).toBe(false);
  });
});

const confirmAdded: MobileReviewAddOffer = {
  name: 'Listerine Cool Mint',
  packageType: 'bottle',
  unitOne: 'bottle',
  unitMany: 'bottles',
  primary: true,
  ask: 'confirm_added',
  shelfCount: 2,
};
const countLeft: MobileReviewAddOffer = { ...confirmAdded, ask: 'count_left', shelfCount: null };
const countOnShelf: MobileReviewAddOffer = {
  ...confirmAdded,
  ask: 'count_on_shelf',
  shelfCount: null,
};

describe('the camera card’s add', () => {
  it('names the camera’s count on the one-tap button, as the web card does', () => {
    expect(
      addActionLabel(confirmAdded, { name: 'Listerine Cool Mint', count: '2' }, 'Supply'),
    ).toBe('Add 2 × Listerine Cool Mint to Supply');
    // No count to name (none typed, or none at all): the plain add.
    expect(addActionLabel(confirmAdded, { name: 'Rinse', count: '' }, 'Supply')).toBe(
      'Add Rinse to Supply',
    );
    expect(addActionLabel(confirmAdded, { name: 'Rinse', count: '0' }, 'Supply')).toBe(
      'Add Rinse to Supply',
    );
    expect(addActionLabel(countLeft, { name: '  ', count: '3' }, null)).toBe(
      'Add Listerine Cool Mint to this room',
    );
  });

  it('asks only what the reading cannot answer', () => {
    expect(addCountQuestion(countLeft)).toBe('How many are left?');
    expect(addCountQuestion(countOnShelf)).toBe('How many are on the shelf now?');
    expect(addCountQuestion(confirmAdded)).toBe('How many are on the shelf now?');
    expect(addChangeLabel(countLeft)).toBe('Change name');
    expect(addChangeLabel(confirmAdded)).toBe('Change count or name');
  });

  it('says where the count comes from', () => {
    expect(addNote(confirmAdded, false)).toBe(
      'The camera saw 2 bottles go on the shelf, so its count starts at 2. If some were already there, change it.',
    );
    expect(addNote({ ...confirmAdded, shelfCount: 1 }, false)).toBe(
      'The camera saw 1 bottle go on the shelf, so its count starts at 1. If some were already there, change it.',
    );
    expect(addNote(countLeft, false)).toBe(
      'Count what is left on the shelf. That number becomes its count.',
    );
    const shelf =
      'Count what is on the shelf now. What the camera saw is already in that number, so it is not applied again.';
    expect(addNote(countOnShelf, true)).toBe(shelf);
    // Once the person opens the count, it is theirs.
    expect(addNote(confirmAdded, true)).toBe(shelf);
  });

  it('posts the camera’s own count as the one tap, and a typed one as the person’s', () => {
    expect(addBody(confirmAdded, { name: ' Listerine Cool Mint ', count: '2' })).toEqual({
      display_name: 'Listerine Cool Mint',
      quantity_on_shelf: 2,
      count_from_camera: true,
    });
    expect(addBody(confirmAdded, { name: 'Listerine Cool Mint', count: '5' })).toEqual({
      display_name: 'Listerine Cool Mint',
      quantity_on_shelf: 5,
    });
    expect(addBody(countLeft, { name: 'Listerine Cool Mint', count: '0' })).toEqual({
      display_name: 'Listerine Cool Mint',
      quantity_on_shelf: 0,
    });
  });

  it.each([
    ['no name', { name: '   ', count: '2' }],
    ['a name too long', { name: 'x'.repeat(201), count: '2' }],
    ['no count', { name: 'Rinse', count: '' }],
    ['a part count', { name: 'Rinse', count: '1.5' }],
    ['a negative count', { name: 'Rinse', count: '-1' }],
    ['more than any count may be', { name: 'Rinse', count: '1000001' }],
  ])('sends nothing with %s', (_label, draft) => {
    expect(addBody(countOnShelf, draft)).toBeNull();
  });

  it('counts in the camera’s package, one or several', () => {
    expect(addUnitWord(confirmAdded, 1)).toBe('bottle');
    expect(addUnitWord(confirmAdded, 0)).toBe('bottles');
    expect(addUnitWord(confirmAdded, null)).toBe('bottles');
    expect(
      addedNotice(
        {
          outcome: 'added',
          inventoryItemId: 'x',
          displayName: 'Rinse',
          quantityOnHand: 1,
          replayed: false,
        },
        confirmAdded,
        'Supply',
      ),
    ).toBe('Added to Supply. 1 bottle of Rinse on the shelf now.');
    expect(
      addedNotice(
        {
          outcome: 'added',
          inventoryItemId: 'x',
          displayName: 'Rinse',
          quantityOnHand: 4,
          replayed: true,
        },
        confirmAdded,
        null,
      ),
    ).toBe('Already added. 4 bottles of Rinse on the shelf now.');
  });
});

describe('the camera card’s unit switch', () => {
  const switchable: MobileReviewUnitSwitch = {
    kind: 'count_in_package',
    itemId: 'item-1',
    itemName: 'Soap',
    packageType: 'bottle',
    packageOne: 'bottle',
    packageMany: 'bottles',
    quantityOnHand: 50,
  };

  it('asks whether one item is one package, with what the count would read', () => {
    expect(unitSwitchQuestion(switchable)).toBe(
      'The camera thinks this is Soap and counted bottles. Is one Soap one bottle? Your 50 on hand would read 50 bottles.',
    );
    expect(unitSwitchQuestion({ ...switchable, quantityOnHand: 1 })).toBe(
      'The camera thinks this is Soap and counted bottles. Is one Soap one bottle? Your 1 on hand would read 1 bottle.',
    );
    expect(unitSwitchQuestion({ ...switchable, quantityOnHand: null })).toBe(
      'The camera thinks this is Soap and counted bottles. Is one Soap one bottle?',
    );
  });

  it('tells an item counted in cases which unit to answer in', () => {
    expect(
      unitSwitchQuestion({
        kind: 'counted_in_other_unit',
        itemId: 'item-1',
        itemName: 'Soap',
        packageMany: 'bottles',
        unitMany: 'cases',
      }),
    ).toBe(
      'The camera thinks this is Soap. It counted bottles, but Soap is counted in cases. If it is Soap, enter the change in cases.',
    );
  });
});
