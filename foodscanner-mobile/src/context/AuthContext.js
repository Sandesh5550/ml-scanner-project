import React, { createContext, useContext, useEffect, useState, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  getToken,
  getRefreshToken,
  saveToken,
  saveRefreshToken,
  clearTokens,
} from '../utils/storage';
import { setUnauthorizedHandler, clearAuthSession, logoutApi } from '../services/api';
import { resetToLogin } from '../utils/navigationRef';

const AuthContext = createContext();

export function AuthProvider({ children }) {
  const [isLoggedIn, setIsLoggedIn] = useState(null);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const logoutInProgressRef = useRef(false);

  useEffect(() => {
    getToken()
      .then((token) => setIsLoggedIn(!!token))
      .catch(() => setIsLoggedIn(false));

    setUnauthorizedHandler(() => {
      clearAuthSession();
      setIsLoggedIn(false);
      resetToLogin();
    });

    return () => {
      setUnauthorizedHandler(null);
    };
  }, []);

  const login = async (token, refreshToken = null) => {
    if (!token) return;
    try {
      await saveToken(token);
      if (refreshToken) {
        await saveRefreshToken(refreshToken);
      }
      setIsLoggedIn(true);
    } catch (loginErr) {
      try {
        await clearTokens();
      } catch (_cleanupErr) {
        console.warn('Partial login token cleanup failed.');
      }
      throw loginErr;
    }
  };

  const logout = async () => {
    if (logoutInProgressRef.current) return;
    logoutInProgressRef.current = true;
    setIsLoggingOut(true);

    let firstCleanupError = null;
    const runCleanupStep = async (label, stepFn) => {
      try {
        await stepFn();
      } catch (err) {
        console.warn(`Logout ${label} failed.`);
        if (!firstCleanupError) {
          firstCleanupError = err instanceof Error ? err : new Error(`Logout ${label} failed.`);
        }
      }
    };

    try {
      try {
        const refreshToken = await getRefreshToken();
        await logoutApi(refreshToken);
      } catch (_e) {
        console.warn('Remote logout revocation failed; continuing local cleanup.');
      }

      await runCleanupStep('token cleanup', clearTokens);
      await runCleanupStep('auth session cleanup', clearAuthSession);
      await runCleanupStep('storage cleanup', () => AsyncStorage.clear());
    } finally {
      setIsLoggedIn(false);
      setIsLoggingOut(false);
      logoutInProgressRef.current = false;
      resetToLogin();
    }

    if (firstCleanupError) {
      throw firstCleanupError;
    }
  };

  return (
    <AuthContext.Provider value={{ isLoggedIn, isLoggingOut, login, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
