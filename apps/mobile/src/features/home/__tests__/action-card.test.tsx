import type { MobileTodayCard } from '@procuremate/shared-types';
import { fireEvent, render, screen } from '@testing-library/react-native';

import { ActionCard } from '../action-card';

const recountCard: MobileTodayCard = {
  id: 'recount',
  kind: 'recount',
  title: '2 rooms need a count',
  detail: 'Confirm what is on the shelves before it drifts.',
  count: 2,
  tone: 'neutral',
  destination: { screen: 'recount' },
};

describe('ActionCard', () => {
  it('renders the recount nudge as a calm, tappable card', async () => {
    const onPress = jest.fn();

    await render(<ActionCard card={recountCard} onPress={onPress} />);

    expect(screen.getByText('2 rooms need a count')).toBeTruthy();
    expect(screen.getByText('Confirm what is on the shelves before it drifts.')).toBeTruthy();
    expect(screen.getByText('Count')).toBeTruthy();
    expect(screen.getByText('2')).toBeTruthy();

    const card = screen.getByRole('button', {
      name: '2 rooms need a count. Confirm what is on the shelves before it drifts.',
    });
    await fireEvent.press(card);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('reads in the singular when one room needs a count', async () => {
    await render(
      <ActionCard
        card={{ ...recountCard, count: 1, title: '1 room needs a count' }}
        onPress={jest.fn()}
      />,
    );

    expect(screen.getByText('1 room needs a count')).toBeTruthy();
  });
});
