// Supabase auth storage backed ONLY by expo-secure-store (iOS Keychain / Android Keystore).
// SecureStore values are limited to ~2 KB on some platforms and a Supabase session JSON is larger,
// so values are transparently split into chunks. Nothing here ever touches AsyncStorage.
import * as SecureStore from 'expo-secure-store';

const CHUNK_SIZE = 1800;
const OPTS: SecureStore.SecureStoreOptions = {
  // Readable after first unlock so background notification handlers still work, but never migrated to another device/backup.
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

// SecureStore keys may only contain [A-Za-z0-9._-]
const safe = (k: string) => k.replace(/[^A-Za-z0-9._-]/g, '_');
const countKey = (k: string) => `${safe(k)}.n`;
const partKey = (k: string, i: number) => `${safe(k)}.${i}`;

async function removeParts(key: string): Promise<void> {
  const n = Number((await SecureStore.getItemAsync(countKey(key), OPTS)) ?? 0);
  for (let i = 0; i < n; i++) await SecureStore.deleteItemAsync(partKey(key, i), OPTS);
  await SecureStore.deleteItemAsync(countKey(key), OPTS);
}

export const secureStorage = {
  async getItem(key: string): Promise<string | null> {
    const n = Number((await SecureStore.getItemAsync(countKey(key), OPTS)) ?? 0);
    if (!Number.isInteger(n) || n <= 0 || n > 64) return null;
    let out = '';
    for (let i = 0; i < n; i++) {
      const part = await SecureStore.getItemAsync(partKey(key, i), OPTS);
      if (part === null) return null; // torn write → treat as signed-out rather than return a corrupt token
      out += part;
    }
    return out;
  },
  async setItem(key: string, value: string): Promise<void> {
    await removeParts(key);
    const parts = value.match(new RegExp(`[\\s\\S]{1,${CHUNK_SIZE}}`, 'g')) ?? [];
    for (let i = 0; i < parts.length; i++) await SecureStore.setItemAsync(partKey(key, i), parts[i]!, OPTS);
    await SecureStore.setItemAsync(countKey(key), String(parts.length), OPTS); // written last = commit marker
  },
  async removeItem(key: string): Promise<void> {
    await removeParts(key);
  },
};
