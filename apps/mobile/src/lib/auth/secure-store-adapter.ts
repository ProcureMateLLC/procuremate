import * as SecureStore from 'expo-secure-store';

import type { SupportedStorage } from '@supabase/supabase-js';

import { authStorageMutationMutex } from './auth-mutex';

const secureOptions: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

export const authStorage: SupportedStorage = {
  getItem: (key) => SecureStore.getItemAsync(key),
  setItem: async (key, value) => {
    const guard = authStorageMutationMutex.captureStorageWrite();
    try {
      await SecureStore.setItemAsync(key, value, secureOptions);
      guard.assertCurrent();
    } finally {
      guard.finish();
    }
  },
  removeItem: (key) => SecureStore.deleteItemAsync(key),
};
