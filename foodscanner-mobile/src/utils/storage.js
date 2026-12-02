/**
 * Platform-separated token storage for PRAMAAN Mobile & Web.
 *
 * Native (iOS / Android):
 *   - Exclusively uses `expo-secure-store` (iOS Keychain / Android Keystore-backed
 *     EncryptedSharedPreferences) for access and refresh token persistence.
 *   - Never silently falls back to unencrypted AsyncStorage on native errors or
 *     unavailability.
 *   - Hardware-backed encryption depends on the target OS and device hardware;
 *     not all emulators or older Android devices guarantee hardware-backed storage.
 *
 * Web:
 *   - `expo-secure-store` is unsupported in web browsers and is never invoked when
 *     `Platform.OS === 'web'`.
 *   - Web builds explicitly use `AsyncStorage` (backed by browser `localStorage`),
 *     which is NOT hardware-encrypted and remains exposed to browser XSS risks.
 *
 * Existing-Session Migration Policy:
 *   - Plaintext tokens from legacy AsyncStorage are NOT automatically migrated to
 *     SecureStore. Native reads exclusively consult SecureStore, so upgrading users
 *     re-authenticate once and store fresh tokens securely.
 *   - Legacy plaintext token keys in AsyncStorage are scrubbed on native secure
 *     writes and on token removal / logout.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

const TOKEN_KEY = 'foodscanner_token';
const REFRESH_TOKEN_KEY = 'foodscanner_refresh_token';

function isWebPlatform() {
  return Platform.OS === 'web';
}

async function ensureNativeSecureStoreAvailable() {
  if (
    !SecureStore ||
    typeof SecureStore.setItemAsync !== 'function' ||
    typeof SecureStore.getItemAsync !== 'function' ||
    typeof SecureStore.deleteItemAsync !== 'function'
  ) {
    throw new Error('SecureStore native module is unavailable.');
  }

  if (typeof SecureStore.isAvailableAsync === 'function') {
    const available = await SecureStore.isAvailableAsync();
    if (!available) {
      throw new Error('SecureStore is unavailable on this native device.');
    }
  }
}

async function scrubLegacyPlaintextKey(key) {
  try {
    await AsyncStorage.removeItem(key);
  } catch (_cleanupErr) {
    // Best-effort legacy plaintext removal; never log key or error internals
  }
}

async function setStoredItem(key, value) {
  if (!value) return;

  if (isWebPlatform()) {
    await AsyncStorage.setItem(key, value);
    return;
  }

  await ensureNativeSecureStoreAvailable();

  try {
    await SecureStore.setItemAsync(key, value);
  } catch (_err) {
    console.error('Secure token storage write failed.');
    throw new Error('Unable to securely persist authentication token.');
  }

  // Remove legacy plaintext copy only after SecureStore persistence succeeds
  await scrubLegacyPlaintextKey(key);
}

async function getStoredItem(key) {
  if (isWebPlatform()) {
    return AsyncStorage.getItem(key);
  }

  try {
    await ensureNativeSecureStoreAvailable();
    const val = await SecureStore.getItemAsync(key);
    return val ?? null;
  } catch (_err) {
    // Never fall back to unencrypted AsyncStorage on native; treat session as absent
    console.warn('Secure token storage read failed; treating token as absent.');
    return null;
  }
}

async function removeStoredItem(key) {
  if (isWebPlatform()) {
    await AsyncStorage.removeItem(key);
    return;
  }

  let deleteError = null;
  try {
    await ensureNativeSecureStoreAvailable();
    await SecureStore.deleteItemAsync(key);
  } catch (_err) {
    console.error('Secure token storage delete failed.');
    deleteError = new Error('Unable to remove authentication token from secure storage.');
  } finally {
    // Always scrub any legacy plaintext entry on native logout/deletion
    await scrubLegacyPlaintextKey(key);
  }

  if (deleteError) {
    throw deleteError;
  }
}

export async function saveToken(token) {
  await setStoredItem(TOKEN_KEY, token);
}

export async function getToken() {
  return getStoredItem(TOKEN_KEY);
}

export async function removeToken() {
  await removeStoredItem(TOKEN_KEY);
}

export async function saveRefreshToken(refreshToken) {
  await setStoredItem(REFRESH_TOKEN_KEY, refreshToken);
}

export async function getRefreshToken() {
  return getStoredItem(REFRESH_TOKEN_KEY);
}

export async function removeRefreshToken() {
  await removeStoredItem(REFRESH_TOKEN_KEY);
}

export async function clearTokens() {
  const results = await Promise.allSettled([removeToken(), removeRefreshToken()]);
  const firstFailure = results.find((result) => result.status === 'rejected');
  if (firstFailure) {
    throw firstFailure.reason;
  }
}
