import { createPreferencesStore, DEFAULT_APP_PREFERENCES } from '../store';

const first = { userId: 'user-1', organizationId: 'org-1' } as const;
const second = { userId: 'user-2', organizationId: 'org-2' } as const;

it('defaults an account with no saved appearance choice to light', async () => {
  const { store } = setup();
  await expect(store.load(first)).resolves.toMatchObject({ colorMode: 'light' });
});

function setup() {
  const values = new Map<string, string>();
  return {
    values,
    store: createPreferencesStore({
      getItem: (key) => Promise.resolve(values.get(key) ?? null),
      removeItem: (key) => {
        values.delete(key);
        return Promise.resolve();
      },
      setItem: (key, value) => {
        values.set(key, value);
        return Promise.resolve();
      },
    }),
  };
}

it('persists applied appearance settings per user and organization', async () => {
  const { store } = setup();
  const preferences = { colorMode: 'dark', reduceMotion: true, textSize: 'large' } as const;
  await store.save(first, preferences);
  await expect(store.load(first)).resolves.toEqual(preferences);
  await expect(store.load(second)).resolves.toEqual(DEFAULT_APP_PREFERENCES);
});

it('removes corrupt values and safely restores defaults', async () => {
  const { store, values } = setup();
  values.set('@procuremate/preferences:v1:user-1:org-1', '{bad json');
  await expect(store.load(first)).resolves.toEqual(DEFAULT_APP_PREFERENCES);
  expect(values.size).toBe(0);
});

it('clears only the current account and organization preferences', async () => {
  const { store } = setup();
  await store.save(first, { colorMode: 'light', reduceMotion: true, textSize: 'extra_large' });
  await store.save(second, { colorMode: 'dark', reduceMotion: false, textSize: 'large' });
  await store.clear(first);
  await expect(store.load(first)).resolves.toEqual(DEFAULT_APP_PREFERENCES);
  await expect(store.load(second)).resolves.toMatchObject({ colorMode: 'dark' });
});
