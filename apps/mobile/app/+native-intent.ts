import type { NativeIntent } from 'expo-router';

import { nativeIntentController } from '../src/lib/navigation/native-intent';

export const redirectSystemPath: NonNullable<NativeIntent['redirectSystemPath']> = (event) =>
  nativeIntentController.redirectSystemPath(event);
