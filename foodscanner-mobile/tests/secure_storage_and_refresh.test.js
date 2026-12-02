const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const SRC_ROOT = path.resolve(__dirname, '../src');

/**
 * Compile and load an ESM source file under `src/` in complete isolation.
 * Avoids mutating Node's global Module._load or require.cache so other test
 * suites cannot be contaminated.
 */
function loadIsolatedModule(relPathFromSrc, externalMocks = {}) {
  const localCache = new Map();

  function resolveAndLoad(targetPath) {
    const absPath = path.resolve(targetPath);
    if (localCache.has(absPath)) {
      return localCache.get(absPath).exports;
    }

    const source = fs.readFileSync(absPath, 'utf8');
    const transpiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React,
        esModuleInterop: true,
        allowJs: true,
      },
      fileName: absPath,
    });

    const mod = { exports: {} };
    localCache.set(absPath, mod);

    const localRequire = (specifier) => {
      if (Object.prototype.hasOwnProperty.call(externalMocks, specifier)) {
        return externalMocks[specifier];
      }
      if (specifier.startsWith('.')) {
        const candidate = path.resolve(path.dirname(absPath), specifier);
        const withExt = fs.existsSync(candidate) ? candidate : `${candidate}.js`;
        return resolveAndLoad(withExt);
      }
      return require(specifier);
    };

    const fn = new Function(
      'exports',
      'require',
      'module',
      '__filename',
      '__dirname',
      transpiled.outputText
    );
    fn(mod.exports, localRequire, mod, absPath, path.dirname(absPath));
    return mod.exports;
  }

  return resolveAndLoad(path.join(SRC_ROOT, relPathFromSrc));
}

function createStorageHarness({
  platformOS = 'ios',
  secureStoreAvailable = true,
  omitSecureStoreMethods = false,
  initialSecure = {},
  initialAsync = {},
} = {}) {
  const secureMap = new Map(Object.entries(initialSecure));
  const asyncMap = new Map(Object.entries(initialAsync));

  const calls = {
    secureSet: [],
    secureGet: [],
    secureDelete: [],
    asyncSet: [],
    asyncGet: [],
    asyncRemove: [],
  };

  const secureStoreMock = omitSecureStoreMethods
    ? {}
    : {
        isAvailableAsync: async () => secureStoreAvailable,
        setItemAsync: async (k, v) => {
          calls.secureSet.push([k, v]);
          secureMap.set(k, v);
        },
        getItemAsync: async (k) => {
          calls.secureGet.push(k);
          return secureMap.has(k) ? secureMap.get(k) : null;
        },
        deleteItemAsync: async (k) => {
          calls.secureDelete.push(k);
          secureMap.delete(k);
        },
      };

  const asyncStorageMock = {
    setItem: async (k, v) => {
      calls.asyncSet.push([k, v]);
      asyncMap.set(k, v);
    },
    getItem: async (k) => {
      calls.asyncGet.push(k);
      return asyncMap.has(k) ? asyncMap.get(k) : null;
    },
    removeItem: async (k) => {
      calls.asyncRemove.push(k);
      asyncMap.delete(k);
    },
    clear: async () => {
      calls.asyncClear = (calls.asyncClear || 0) + 1;
      asyncMap.clear();
    },
  };

  const platformMock = { Platform: { OS: platformOS } };

  const loadStorage = () =>
    loadIsolatedModule('utils/storage.js', {
      'react-native': platformMock,
      'expo-secure-store': secureStoreMock,
      '@react-native-async-storage/async-storage': asyncStorageMock,
    });

  return {
    secureMap,
    asyncMap,
    calls,
    secureStoreMock,
    asyncStorageMock,
    platformMock,
    loadStorage,
  };
}

describe('Phase 14A: Mobile Secure Token Storage (Real storage.js & api.js)', () => {
  test('1. Native iOS/Android saves, reads, and deletes tokens exclusively via SecureStore', async () => {
    for (const os of ['ios', 'android']) {
      const h = createStorageHarness({ platformOS: os });
      const storage = h.loadStorage();

      await storage.saveToken('secret_access_jwt_123');
      await storage.saveRefreshToken('secret_refresh_jwt_456');

      assert.equal(h.calls.secureSet.length, 2);
      assert.equal(h.calls.asyncSet.length, 0, `${os} must never write tokens to AsyncStorage`);

      assert.equal(await storage.getToken(), 'secret_access_jwt_123');
      assert.equal(await storage.getRefreshToken(), 'secret_refresh_jwt_456');
      assert.equal(h.calls.asyncGet.length, 0, `${os} must never read tokens from AsyncStorage`);

      await storage.clearTokens();
      assert.equal(h.calls.secureDelete.length, 2);
      assert.equal(await storage.getToken(), null);
      assert.equal(await storage.getRefreshToken(), null);
    }
  });

  test('2. Empty or falsy token values are ignored safely without storage writes', async () => {
    const h = createStorageHarness({ platformOS: 'ios' });
    const storage = h.loadStorage();

    await storage.saveToken('');
    await storage.saveToken(null);
    await storage.saveRefreshToken(undefined);

    assert.equal(h.calls.secureSet.length, 0);
    assert.equal(h.calls.asyncSet.length, 0);
  });

  test('3. Native never falls back to AsyncStorage when SecureStore write fails and never logs secrets', async () => {
    const h = createStorageHarness({ platformOS: 'android' });
    const sensitiveToken = 'super_sensitive_jwt_do_not_log_999';
    h.secureStoreMock.setItemAsync = async () => {
      throw new Error(`Keystore failure for ${sensitiveToken}`);
    };

    const loggedMessages = [];
    const origError = console.error;
    console.error = (...args) => loggedMessages.push(args.join(' '));

    try {
      const storage = h.loadStorage();
      await assert.rejects(
        () => storage.saveToken(sensitiveToken),
        /Unable to securely persist authentication token/
      );
      await assert.rejects(
        () => storage.saveRefreshToken(sensitiveToken),
        /Unable to securely persist authentication token/
      );

      assert.equal(h.calls.asyncSet.length, 0, 'Must never fall back to AsyncStorage on write error');
      for (const msg of loggedMessages) {
        assert.equal(msg.includes(sensitiveToken), false, 'Error log must never leak token material');
      }
    } finally {
      console.error = origError;
    }
  });

  test('4. Native never falls back to AsyncStorage when SecureStore read fails and returns null safely', async () => {
    const h = createStorageHarness({
      platformOS: 'ios',
      initialAsync: {
        foodscanner_token: 'legacy_plaintext_access',
        foodscanner_refresh_token: 'legacy_plaintext_refresh',
      },
    });
    h.secureStoreMock.getItemAsync = async () => {
      throw new Error('Keychain locked');
    };

    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));

    try {
      const storage = h.loadStorage();
      assert.equal(await storage.getToken(), null);
      assert.equal(await storage.getRefreshToken(), null);
      assert.equal(h.calls.asyncGet.length, 0, 'Must never fall back to AsyncStorage on read error');
      assert.equal(warnings.length, 2);
      for (const msg of warnings) {
        assert.equal(msg.includes('legacy_plaintext'), false);
      }
    } finally {
      console.warn = origWarn;
    }
  });

  test('5. Unavailable SecureStore module or isAvailableAsync=false rejects native writes without AsyncStorage fallback', async () => {
    for (const opts of [
      { platformOS: 'ios', secureStoreAvailable: false },
      { platformOS: 'android', omitSecureStoreMethods: true },
    ]) {
      const h = createStorageHarness(opts);
      const storage = h.loadStorage();

      await assert.rejects(() => storage.saveToken('tok_123'), /unavailable/i);
      await assert.rejects(() => storage.saveRefreshToken('ref_123'), /unavailable/i);
      assert.equal(h.calls.asyncSet.length, 0);

      const origWarn = console.warn;
      console.warn = () => {};
      try {
        assert.equal(await storage.getToken(), null);
        assert.equal(await storage.getRefreshToken(), null);
        assert.equal(h.calls.asyncGet.length, 0);
      } finally {
        console.warn = origWarn;
      }
    }
  });

  test('6. Legacy plaintext migration policy: native reads ignore AsyncStorage; secure write and delete scrub legacy keys', async () => {
    const h = createStorageHarness({
      platformOS: 'ios',
      initialAsync: {
        foodscanner_token: 'old_plaintext_access',
        foodscanner_refresh_token: 'old_plaintext_refresh',
      },
    });
    const storage = h.loadStorage();

    // Policy: legacy plaintext tokens are NOT silently read or auto-migrated
    assert.equal(await storage.getToken(), null);
    assert.equal(await storage.getRefreshToken(), null);
    assert.equal(h.asyncMap.get('foodscanner_token'), 'old_plaintext_access');

    // If SecureStore write fails, legacy entry is NOT prematurely removed
    const origErr = console.error;
    console.error = () => {};
    try {
      h.secureStoreMock.setItemAsync = async () => {
        throw new Error('Transient write failure');
      };
      await assert.rejects(() => storage.saveToken('new_access'));
      assert.equal(h.asyncMap.get('foodscanner_token'), 'old_plaintext_access');
    } finally {
      console.error = origErr;
    }

    // Once SecureStore write succeeds, legacy plaintext entry IS scrubbed
    h.secureStoreMock.setItemAsync = async (k, v) => {
      h.secureMap.set(k, v);
    };
    await storage.saveToken('new_secure_access');
    await storage.saveRefreshToken('new_secure_refresh');

    assert.equal(h.secureMap.get('foodscanner_token'), 'new_secure_access');
    assert.equal(h.secureMap.get('foodscanner_refresh_token'), 'new_secure_refresh');
    assert.equal(h.asyncMap.has('foodscanner_token'), false);
    assert.equal(h.asyncMap.has('foodscanner_refresh_token'), false);
  });

  test('7. Native deletion scrubs legacy plaintext entries even if SecureStore delete fails', async () => {
    const h = createStorageHarness({
      platformOS: 'android',
      initialSecure: {
        foodscanner_token: 'sec_acc',
        foodscanner_refresh_token: 'sec_ref',
      },
      initialAsync: {
        foodscanner_token: 'old_acc',
        foodscanner_refresh_token: 'old_ref',
      },
    });
    h.secureStoreMock.deleteItemAsync = async () => {
      throw new Error('Keystore delete failed');
    };

    const origErr = console.error;
    console.error = () => {};
    try {
      const storage = h.loadStorage();
      await assert.rejects(
        () => storage.clearTokens(),
        /Unable to remove authentication token from secure storage/
      );
      assert.equal(h.asyncMap.has('foodscanner_token'), false);
      assert.equal(h.asyncMap.has('foodscanner_refresh_token'), false);
    } finally {
      console.error = origErr;
    }
  });

  test('8. Web platform separates cleanly from SecureStore and uses AsyncStorage exclusively', async () => {
    const h = createStorageHarness({
      platformOS: 'web',
      secureStoreAvailable: false,
      omitSecureStoreMethods: true,
    });
    const storage = h.loadStorage();

    await storage.saveToken('web_access_token');
    await storage.saveRefreshToken('web_refresh_token');

    assert.equal(h.calls.secureSet.length, 0);
    assert.equal(h.calls.asyncSet.length, 2);
    assert.equal(await storage.getToken(), 'web_access_token');
    assert.equal(await storage.getRefreshToken(), 'web_refresh_token');

    await storage.clearTokens();
    assert.equal(await storage.getToken(), null);
    assert.equal(await storage.getRefreshToken(), null);
    assert.equal(h.calls.asyncRemove.length, 2);
  });

  test('9. Real api.js interceptor handles concurrent 401 refresh, rotated tokens in SecureStore, and retries', async () => {
    const h = createStorageHarness({
      platformOS: 'ios',
      initialSecure: {
        foodscanner_token: 'expired_access_1',
        foodscanner_refresh_token: 'refresh_token_1',
      },
    });

    let refreshNetworkCalls = 0;
    let protectedNetworkCalls = 0;
    let requestInterceptorFn = null;
    let responseSuccessFn = null;
    let responseErrorFn = null;

    const mockClient = async (config) => {
      // Simulate Axios executing request interceptor then dispatching network call
      const cfg = requestInterceptorFn
        ? await requestInterceptorFn({ ...config, headers: { ...(config.headers || {}) } })
        : config;
      protectedNetworkCalls += 1;

      if (cfg.headers?.Authorization !== 'Bearer rotated_access_2') {
        const err = new Error('Unauthorized');
        err.config = cfg;
        err.response = { status: 401, data: { detail: 'Token expired' } };
        return responseErrorFn(err);
      }

      const okRes = { status: 200, data: { ok: true, url: cfg.url } };
      return responseSuccessFn ? responseSuccessFn(okRes) : okRes;
    };

    mockClient.defaults = { headers: { common: {} } };
    mockClient.interceptors = {
      request: {
        use: (fn) => {
          requestInterceptorFn = fn;
        },
      },
      response: {
        use: (onFulfilled, onRejected) => {
          responseSuccessFn = onFulfilled;
          responseErrorFn = onRejected;
        },
      },
    };
    mockClient.post = async (url, payload) => {
      if (url === '/auth/logout') {
        return { data: { status: 'logged_out', received: payload } };
      }
      return { data: {} };
    };

    const axiosMock = {
      create: () => mockClient,
      post: async (url, body) => {
        if (url.endsWith('/auth/refresh')) {
          refreshNetworkCalls += 1;
          assert.equal(body.refresh_token, 'refresh_token_1');
          // Delay briefly so concurrent 401s queue behind _isRefreshing
          await new Promise((r) => setTimeout(r, 20));
          return {
            data: {
              access_token: 'rotated_access_2',
              refresh_token: 'rotated_refresh_2',
            },
          };
        }
        throw new Error(`Unexpected raw axios.post to ${url}`);
      },
    };

    const origLog = console.log;
    console.log = () => {};
    let api;
    try {
      api = loadIsolatedModule('services/api.js', {
        axios: axiosMock,
        'react-native': h.platformMock,
        'expo-constants': { expoConfig: {} },
        'expo-secure-store': h.secureStoreMock,
        '@react-native-async-storage/async-storage': h.asyncStorageMock,
        '@react-navigation/native': {
          createNavigationContainerRef: () => ({ isReady: () => false, reset: () => {} }),
        },
      });
    } finally {
      console.log = origLog;
    }

    // Dispatch two concurrent protected requests that both initially fail with 401
    const [resA, resB] = await Promise.all([
      mockClient({ url: '/report/daily', method: 'get' }),
      mockClient({ url: '/report/weekly', method: 'get' }),
    ]);

    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
    assert.equal(refreshNetworkCalls, 1, 'Concurrent 401s must coalesce into a single /auth/refresh call');
    assert.equal(protectedNetworkCalls, 4, 'Two initial 401s + two successful retries');

    // Verify rotated tokens persisted exclusively in SecureStore
    assert.equal(h.secureMap.get('foodscanner_token'), 'rotated_access_2');
    assert.equal(h.secureMap.get('foodscanner_refresh_token'), 'rotated_refresh_2');
    assert.equal(h.calls.asyncSet.length, 0);

    // Verify logoutApi forwards refresh token cleanly
    const logoutRes = await api.logoutApi('rotated_refresh_2');
    assert.deepEqual(logoutRes, {
      status: 'logged_out',
      received: { refresh_token: 'rotated_refresh_2' },
    });
  });

  test('10. Real api.js clears SecureStore tokens and invokes unauthorizedHandler when refresh fails', async () => {
    const h = createStorageHarness({
      platformOS: 'android',
      initialSecure: {
        foodscanner_token: 'expired_access',
        foodscanner_refresh_token: 'revoked_refresh',
      },
      initialAsync: {
        foodscanner_token: 'legacy_leftover_access',
        foodscanner_refresh_token: 'legacy_leftover_refresh',
      },
    });

    let requestInterceptorFn = null;
    let responseErrorFn = null;
    let unauthorizedCalls = 0;

    const mockClient = async (config) => {
      const cfg = await requestInterceptorFn({ ...config, headers: { ...(config.headers || {}) } });
      const err = new Error('Unauthorized');
      err.config = cfg;
      err.response = { status: 401, data: { detail: 'Session expired' } };
      return responseErrorFn(err);
    };
    mockClient.defaults = { headers: { common: {} } };
    mockClient.interceptors = {
      request: {
        use: (fn) => {
          requestInterceptorFn = fn;
        },
      },
      response: {
        use: (_ok, onRejected) => {
          responseErrorFn = onRejected;
        },
      },
    };

    const axiosMock = {
      create: () => mockClient,
      post: async () => {
        const err = new Error('Refresh rejected');
        err.response = { status: 401 };
        throw err;
      },
    };

    const origLog = console.log;
    console.log = () => {};
    let api;
    try {
      api = loadIsolatedModule('services/api.js', {
        axios: axiosMock,
        'react-native': h.platformMock,
        'expo-constants': { expoConfig: {} },
        'expo-secure-store': h.secureStoreMock,
        '@react-native-async-storage/async-storage': h.asyncStorageMock,
        '@react-navigation/native': {
          createNavigationContainerRef: () => ({ isReady: () => false, reset: () => {} }),
        },
      });
    } finally {
      console.log = origLog;
    }

    api.setUnauthorizedHandler(() => {
      unauthorizedCalls += 1;
    });

    await assert.rejects(
      () => mockClient({ url: '/scan', method: 'post' }),
      /Unauthorized/
    );

    assert.equal(unauthorizedCalls, 1);
    assert.equal(h.secureMap.has('foodscanner_token'), false);
    assert.equal(h.secureMap.has('foodscanner_refresh_token'), false);
    assert.equal(h.asyncMap.has('foodscanner_token'), false);
    assert.equal(h.asyncMap.has('foodscanner_refresh_token'), false);
  });

  function createAuthContextHarness({
    storageHarness,
    clearAuthSessionImpl = null,
    logoutApiImpl = null,
  } = {}) {
    const h = storageHarness || createStorageHarness({ platformOS: 'ios' });
    const stateValues = [null, false];
    let stateIndex = 0;
    const isLoggedInHistory = [];
    const isLoggingOutHistory = [];
    let resetToLoginCalls = 0;
    let clearAuthSessionCalls = 0;
    let providerValue = null;

    const reactMock = {
      createContext: () => ({
        Provider: (props) => {
          providerValue = props.value;
          return null;
        },
      }),
      useContext: () => providerValue,
      useState: (initial) => {
        const idx = stateIndex++;
        stateValues[idx] = initial;
        const setter = (next) => {
          const prev = stateValues[idx];
          const resolved = typeof next === 'function' ? next(prev) : next;
          stateValues[idx] = resolved;
          if (idx === 0) isLoggedInHistory.push(resolved);
          if (idx === 1) isLoggingOutHistory.push(resolved);
        };
        return [stateValues[idx], setter];
      },
      useRef: (initial) => ({ current: initial }),
      useEffect: () => {},
      createElement: (type, props, ...children) => {
        if (typeof type === 'function') return type({ ...props, children });
        return { type, props };
      },
    };

    const apiMock = {
      setUnauthorizedHandler: () => {},
      clearAuthSession: () => {
        clearAuthSessionCalls += 1;
        if (clearAuthSessionImpl) clearAuthSessionImpl();
      },
      logoutApi: async (rt) => {
        if (logoutApiImpl) return logoutApiImpl(rt);
        return { status: 'logged_out' };
      },
    };

    const authModule = loadIsolatedModule('context/AuthContext.js', {
      react: reactMock,
      '@react-native-async-storage/async-storage': h.asyncStorageMock,
      'expo-secure-store': h.secureStoreMock,
      'react-native': h.platformMock,
      '../services/api': apiMock,
      '../utils/navigationRef': {
        resetToLogin: () => {
          resetToLoginCalls += 1;
        },
      },
    });

    authModule.AuthProvider({ children: null });

    return {
      auth: providerValue,
      stateValues,
      isLoggedInHistory,
      isLoggingOutHistory,
      getResetToLoginCalls: () => resetToLoginCalls,
      getClearAuthSessionCalls: () => clearAuthSessionCalls,
    };
  }

  test('11. Partial login failure: cleans up access token, keeps user logged out, preserves original error, and never logs tokens', async () => {
    const accessSecret = 'secret_partial_access_abc';
    const refreshSecret = 'secret_partial_refresh_xyz';

    // Case A: access save succeeds, refresh save fails -> rollback clears access token
    const hA = createStorageHarness({ platformOS: 'ios' });
    hA.secureStoreMock.setItemAsync = async (key, val) => {
      hA.calls.secureSet.push([key, val]);
      if (key === 'foodscanner_refresh_token') {
        throw new Error(`Keychain error for ${refreshSecret}`);
      }
      hA.secureMap.set(key, val);
    };

    const logsA = [];
    const origErr = console.error;
    const origWarn = console.warn;
    console.error = (...args) => logsA.push(args.join(' '));
    console.warn = (...args) => logsA.push(args.join(' '));

    try {
      const ctxA = createAuthContextHarness({ storageHarness: hA });
      await assert.rejects(
        () => ctxA.auth.login(accessSecret, refreshSecret),
        /Unable to securely persist authentication token/
      );

      assert.equal(hA.secureMap.has('foodscanner_token'), false, 'Access token must be rolled back');
      assert.equal(hA.secureMap.has('foodscanner_refresh_token'), false);
      assert.equal(ctxA.isLoggedInHistory.includes(true), false, 'User must not be marked logged in');
      for (const msg of logsA) {
        assert.equal(msg.includes(accessSecret), false);
        assert.equal(msg.includes(refreshSecret), false);
      }
    } finally {
      console.error = origErr;
      console.warn = origWarn;
    }

    // Case B: refresh save fails AND cleanup delete also fails -> original login error is preserved
    const hB = createStorageHarness({ platformOS: 'android' });
    hB.secureStoreMock.setItemAsync = async (key, val) => {
      if (key === 'foodscanner_refresh_token') {
        throw new Error('Refresh write failed');
      }
      hB.secureMap.set(key, val);
    };
    hB.secureStoreMock.deleteItemAsync = async () => {
      throw new Error('Cleanup delete failed');
    };

    const logsB = [];
    console.error = (...args) => logsB.push(args.join(' '));
    console.warn = (...args) => logsB.push(args.join(' '));
    try {
      const ctxB = createAuthContextHarness({ storageHarness: hB });
      await assert.rejects(
        () => ctxB.auth.login(accessSecret, refreshSecret),
        /Unable to securely persist authentication token/
      );
      assert.equal(ctxB.isLoggedInHistory.includes(true), false);
      assert.ok(logsB.some((m) => m.includes('Partial login token cleanup failed')));
      for (const msg of logsB) {
        assert.equal(msg.includes(accessSecret), false);
        assert.equal(msg.includes(refreshSecret), false);
      }
    } finally {
      console.error = origErr;
      console.warn = origWarn;
    }
  });

  test('12. Resilient logout cleanup: continues refresh deletion, clearAuthSession, AsyncStorage.clear, and logged-out transition on failures', async () => {
    const accessSecret = 'logout_access_secret_111';
    const refreshSecret = 'logout_refresh_secret_222';

    // Case A: access-token deletion fails, refresh-token deletion succeeds, rest of cleanup completes
    const hA = createStorageHarness({
      platformOS: 'ios',
      initialSecure: {
        foodscanner_token: accessSecret,
        foodscanner_refresh_token: refreshSecret,
      },
      initialAsync: { cached_pref: '1' },
    });
    hA.secureStoreMock.deleteItemAsync = async (key) => {
      hA.calls.secureDelete.push(key);
      if (key === 'foodscanner_token') {
        throw new Error(`Keychain delete error for ${accessSecret}`);
      }
      hA.secureMap.delete(key);
    };

    const logsA = [];
    const origErr = console.error;
    const origWarn = console.warn;
    console.error = (...args) => logsA.push(args.join(' '));
    console.warn = (...args) => logsA.push(args.join(' '));
    try {
      const ctxA = createAuthContextHarness({ storageHarness: hA });
      await assert.rejects(
        () => ctxA.auth.logout(),
        /Unable to remove authentication token from secure storage/
      );

      assert.deepEqual(hA.calls.secureDelete.sort(), ['foodscanner_refresh_token', 'foodscanner_token']);
      assert.equal(hA.secureMap.has('foodscanner_refresh_token'), false, 'Refresh token must still be deleted');
      assert.equal(ctxA.getClearAuthSessionCalls(), 1, 'clearAuthSession must still run');
      assert.equal(hA.calls.asyncClear, 1, 'AsyncStorage.clear must still run');
      assert.equal(hA.asyncMap.size, 0);
      assert.equal(ctxA.stateValues[0], false, 'isLoggedIn must transition to false');
      assert.equal(ctxA.stateValues[1], false, 'isLoggingOut must reset to false');
      assert.equal(ctxA.getResetToLoginCalls(), 1, 'resetToLogin must be invoked');
      for (const msg of logsA) {
        assert.equal(msg.includes(accessSecret), false);
        assert.equal(msg.includes(refreshSecret), false);
      }
    } finally {
      console.error = origErr;
      console.warn = origWarn;
    }

    // Case B: multiple cleanup steps fail -> all attempted, logged-out state reached, first error preserved
    const hB = createStorageHarness({
      platformOS: 'android',
      initialSecure: {
        foodscanner_token: accessSecret,
        foodscanner_refresh_token: refreshSecret,
      },
    });
    hB.secureStoreMock.deleteItemAsync = async (key) => {
      hB.calls.secureDelete.push(key);
      throw new Error('SecureStore delete error');
    };
    hB.asyncStorageMock.clear = async () => {
      hB.calls.asyncClear = (hB.calls.asyncClear || 0) + 1;
      throw new Error('AsyncStorage clear secondary error');
    };

    const logsB = [];
    console.error = (...args) => logsB.push(args.join(' '));
    console.warn = (...args) => logsB.push(args.join(' '));
    try {
      const ctxB = createAuthContextHarness({
        storageHarness: hB,
        clearAuthSessionImpl: () => {
          throw new Error('Header clear secondary error');
        },
      });

      await assert.rejects(
        () => ctxB.auth.logout(),
        /Unable to remove authentication token from secure storage/
      );

      assert.equal(hB.calls.secureDelete.length, 2);
      assert.equal(ctxB.getClearAuthSessionCalls(), 1);
      assert.equal(hB.calls.asyncClear, 1);
      assert.equal(ctxB.stateValues[0], false);
      assert.equal(ctxB.stateValues[1], false);
      assert.equal(ctxB.getResetToLoginCalls(), 1);
      for (const msg of logsB) {
        assert.equal(msg.includes(accessSecret), false);
        assert.equal(msg.includes(refreshSecret), false);
      }
    } finally {
      console.error = origErr;
      console.warn = origWarn;
    }
  });

  test('13. Real api.js 401 teardown still invokes clearAuthSession and unauthorizedHandler when clearTokens fails', async () => {
    const h = createStorageHarness({
      platformOS: 'ios',
      initialSecure: {
        foodscanner_token: 'expired_acc',
        foodscanner_refresh_token: 'revoked_ref',
      },
    });
    h.secureStoreMock.deleteItemAsync = async () => {
      throw new Error('Keychain unavailable during 401 teardown');
    };

    let requestInterceptorFn = null;
    let responseErrorFn = null;
    let unauthorizedCalls = 0;

    const mockClient = async (config) => {
      const cfg = await requestInterceptorFn({ ...config, headers: { ...(config.headers || {}) } });
      const err = new Error('Unauthorized');
      err.config = cfg;
      err.response = { status: 401, data: { detail: 'Session expired' } };
      return responseErrorFn(err);
    };
    mockClient.defaults = { headers: { common: { Authorization: 'Bearer stale_default_header' } } };
    mockClient.interceptors = {
      request: { use: (fn) => { requestInterceptorFn = fn; } },
      response: { use: (_ok, onRejected) => { responseErrorFn = onRejected; } },
    };

    const axiosMock = {
      create: () => mockClient,
      post: async () => {
        const err = new Error('Refresh rejected');
        err.response = { status: 401 };
        throw err;
      },
    };

    const origLog = console.log;
    const origErr = console.error;
    const origWarn = console.warn;
    console.log = () => {};
    console.error = () => {};
    console.warn = () => {};
    try {
      const api = loadIsolatedModule('services/api.js', {
        axios: axiosMock,
        'react-native': h.platformMock,
        'expo-constants': { expoConfig: {} },
        'expo-secure-store': h.secureStoreMock,
        '@react-native-async-storage/async-storage': h.asyncStorageMock,
        '@react-navigation/native': {
          createNavigationContainerRef: () => ({ isReady: () => false, reset: () => {} }),
        },
      });

      api.setUnauthorizedHandler(() => {
        unauthorizedCalls += 1;
      });

      await assert.rejects(
        () => mockClient({ url: '/scan', method: 'post' }),
        /Unauthorized/
      );

      assert.equal(mockClient.defaults.headers.common.Authorization, undefined);
      assert.equal(unauthorizedCalls, 1);
    } finally {
      console.log = origLog;
      console.error = origErr;
      console.warn = origWarn;
    }
  });
});
