const store: Record<string, string> = {};
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async (k: string) => store[k] ?? null),
  setItem: jest.fn(async (k: string, v: string) => { store[k] = v; }),
  removeItem: jest.fn(async (k: string) => { delete store[k]; }),
}));
import { runStorageMigrations, MIGRATIONS, STORAGE_SCHEMA_VERSION_KEY, QUARANTINE_PREFIX } from '../services/storage-migrations';

const good = { id: '1', address: 'GA', nickname: 'a', createdAt: 1, updatedAt: 1 };
beforeEach(() => { Object.keys(store).forEach(k => delete store[k]); });

describe('storage migrations', () => {
  it('upgrades v0 -> v2, keeps good contacts, quarantines bad ones', async () => {
    store['contacts'] = JSON.stringify([good, { bogus: true }]);
    expect(await runStorageMigrations()).toBe(2);
    const contacts = JSON.parse(store['contacts']);
    expect(contacts).toEqual([{ ...good, memoRequired: false }]);
    expect(JSON.parse(store[`${QUARANTINE_PREFIX}contacts`])).toEqual([{ bogus: true }]);
    expect(store[STORAGE_SCHEMA_VERSION_KEY]).toBe('2');
  });
  it('is idempotent', async () => {
    store['contacts'] = JSON.stringify([good]);
    await runStorageMigrations();
    const first = store['contacts'];
    store[STORAGE_SCHEMA_VERSION_KEY] = '0';
    await runStorageMigrations();
    expect(store['contacts']).toBe(first);
  });
  it('recovers from corrupt JSON without throwing', async () => {
    store['contacts'] = '{not json';
    store['quickex.offline-queue.v1'] = '[{"id":"q1"}]';
    await expect(runStorageMigrations()).resolves.toBe(2);
    expect(store['contacts']).toBeUndefined();
    expect(store['quickex.offline-queue.v1']).toBe('[{"id":"q1"}]');
  });
  it('resumes after a crash mid-migration', async () => {
    store['contacts'] = JSON.stringify([good]);
    const failing = [MIGRATIONS[0], { ...MIGRATIONS[1], run: async () => { throw new Error('crash'); } }];
    expect(await runStorageMigrations(failing)).toBe(1);
    expect(await runStorageMigrations()).toBe(2);
  });
});
