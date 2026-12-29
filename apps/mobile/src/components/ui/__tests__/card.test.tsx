import { render, screen } from '@testing-library/react-native';
import { Text } from 'react-native';

import { Card } from '../card';

it('gives an interactive card a 44-point minimum target', async () => {
  await render(
    <Card accessibilityLabel="Open pantry" onPress={() => undefined}>
      <Text>Pantry</Text>
    </Card>,
  );

  expect(screen.getByRole('button', { name: 'Open pantry' })).toHaveStyle({ minHeight: 44 });
});
