import * as LocalAuthentication from 'expo-local-authentication';

export async function biometricsAvailable(): Promise<boolean> {
  return (await LocalAuthentication.hasHardwareAsync()) && (await LocalAuthentication.isEnrolledAsync());
}

/**
 * Prompt for Face ID / fingerprint (device passcode as fallback).
 * Call on cold start / resume when settings.biometric_lock is on, and before revealing API keys or exporting data.
 */
export async function authenticate(reason = 'Unlock ChronoScript'): Promise<boolean> {
  if (!(await biometricsAvailable())) return false;
  const r = await LocalAuthentication.authenticateAsync({
    promptMessage: reason, cancelLabel: 'Cancel', disableDeviceFallback: false,
  });
  return r.success;
}
