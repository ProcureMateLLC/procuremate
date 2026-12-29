import type { ComponentProps } from 'react';

import type { ProcureMateMark } from '../brand/procuremate-mark';
import type { AppScreen } from './app-screen';
import type { Card } from './card';

const appScreenProps: ComponentProps<typeof AppScreen> = {
  // @ts-expect-error AppScreen owns its canvas color.
  style: { backgroundColor: '#7157D9' },
};

const cardProps: ComponentProps<typeof Card> = {
  // @ts-expect-error Card owns its surface and border colors.
  style: { borderColor: '#7157D9' },
};

const markProps: ComponentProps<typeof ProcureMateMark> = {
  // @ts-expect-error ProcureMateMark owns its asset tint and presentation.
  style: { tintColor: '#7157D9' },
};

void appScreenProps;
void cardProps;
void markProps;
