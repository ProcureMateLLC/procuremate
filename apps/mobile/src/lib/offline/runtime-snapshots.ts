import AsyncStorage from '@react-native-async-storage/async-storage';

import { createSnapshotStore } from './snapshot-store';

export const mobileSnapshotStore = createSnapshotStore({ now: Date.now, storage: AsyncStorage });
