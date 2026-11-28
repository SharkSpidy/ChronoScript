import 'react-native-url-polyfill/auto';
import { createClient } from '@supabase/supabase-js';
import { AppState } from 'react-native';
import { secureStorage } from './security/secureStorage';

// EXPO_PUBLIC_* values are bundled into the app and visible to anyone. Only the project URL and the
// *anon* key belong here — the anon key is safe ONLY because every table is protected by RLS.
// NEVER put the service_role key, an LLM key, or any other secret in an EXPO_PUBLIC_ variable.
const url = process.env.EXPO_PUBLIC_SUPABASE_URL;
const anon = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;

if (!url || !anon) {
  throw new Error('Missing EXPO_PUBLIC_SUPABASE_URL / EXPO_PUBLIC_SUPABASE_ANON_KEY — copy .env.example to .env');
}
if (!url.startsWith('https://')) throw new Error('EXPO_PUBLIC_SUPABASE_URL must be https://');

export const supabase = createClient(url, anon, {
  auth: {
    storage: secureStorage,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
  },
});

// Refresh tokens only while the app is in the foreground.
AppState.addEventListener('change', (s) => {
  if (s === 'active') void supabase.auth.startAutoRefresh();
  else void supabase.auth.stopAutoRefresh();
});
