import AsyncStorage from '@react-native-async-storage/async-storage';

import { createPreferencesStore } from './store';

export const appPreferencesStore = createPreferencesStore(AsyncStorage);
