import AsyncStorage from '@react-native-async-storage/async-storage';

export const STORAGE_SCHEMA_VERSION_KEY = 'quickex_storage_schema_version';
export const QUARANTINE_PREFIX = 'quickex.quarantine.';
const CONTACTS_KEY = 'contacts';
const QUEUE_KEY = 'quickex.offline-queue.v1';

export interface MigrationStep {
  version: number;
  name: string;
  run: () => Promise<void>;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

export const isContactRecord = (v: unknown): v is Rec =>
  isRec(v) && typeof v.id === 'string' && typeof v.address === 'string' && typeof v.nickname === 'string';

export const isQueueRecord = (v: unknown): v is Rec =>
  isRec(v) && typeof v.id === 'string';

async function quarantine(name: string, payload: unknown): Promise<void> {
  const key = `${QUARANTINE_PREFIX}${name}`;
  let existing: unknown[] = [];
  try {
    const raw = await AsyncStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) existing = parsed;
  } catch {
    existing = [];
  }
  await AsyncStorage.setItem(key, JSON.stringify([...existing, payload]));
}

/**
 * Re-read an array blob, keep records passing `guard` (after `transform`),
 * and quarantine the rest. Unparseable blobs are quarantined whole.
 * Idempotent: running twice yields the same stored value.
 */
export async function migrateArrayKey(
  key: string,
  name: string,
  guard: (v: unknown) => boolean,
  transform: (v: Rec) => Rec = v => v,
): Promise<void> {
  const raw = await AsyncStorage.getItem(key);
  if (raw == null) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    await quarantine(name, { corruptRaw: raw });
    await AsyncStorage.removeItem(key);
    return;
  }
  if (!Array.isArray(parsed)) {
    await quarantine(name, { corruptRaw: raw });
    await AsyncStorage.removeItem(key);
    return;
  }
  const kept: unknown[] = [];
  for (const item of parsed) {
    const next = isRec(item) ? transform(item) : item;
    if (guard(next)) kept.push(next);
    else await quarantine(name, item);
  }
  await AsyncStorage.setItem(key, JSON.stringify(kept));
}

/**
 * v1: validate legacy unversioned contacts and offline-queue blobs.
 * v2: backfill contacts.memoRequired = false.
 * SecureStore items (wallet credentials) are intentionally untouched, so
 * sensitive values never pass through AsyncStorage or logs.
 */
export const MIGRATIONS: MigrationStep[] = [
  {
    version: 1,
    name: 'validate-legacy-blobs',
    run: async () => {
      await migrateArrayKey(CONTACTS_KEY, 'contacts', isContactRecord);
      await migrateArrayKey(QUEUE_KEY, 'offline-queue', isQueueRecord);
    },
  },
  {
    version: 2,
    name: 'contacts-memo-required',
    run: async () => {
      await migrateArrayKey(CONTACTS_KEY, 'contacts', isContactRecord, c =>
        typeof c.memoRequired === 'boolean' ? c : { ...c, memoRequired: false },
      );
    },
  },
];

export async function getStorageSchemaVersion(): Promise<number> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_SCHEMA_VERSION_KEY);
    const n = raw == null ? 0 : parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * Run pending steps in order. The version is persisted after each step, so a
 * crash mid-way resumes at the failed step (steps are idempotent). A failing
 * step stops the run but never throws, so cold boot is not blocked.
 */
export async function runStorageMigrations(steps: MigrationStep[] = MIGRATIONS): Promise<number> {
  let current = await getStorageSchemaVersion();
  for (const step of [...steps].sort((a, b) => a.version - b.version)) {
    if (step.version <= current) continue;
    try {
      await step.run();
      await AsyncStorage.setItem(STORAGE_SCHEMA_VERSION_KEY, String(step.version));
      current = step.version;
    } catch {
      break;
    }
  }
  return current;
}
