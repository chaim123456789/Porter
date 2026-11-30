import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import {
  getToken as getFirebaseAppCheckToken,
  initializeAppCheck,
  ReCaptchaEnterpriseProvider,
  type AppCheck,
} from 'firebase/app-check';
import { getAI, GoogleAIBackend, type AI } from 'firebase/ai';
import { getAuth, signInAnonymously, type Auth } from 'firebase/auth';
import { getFirestore, type Firestore } from 'firebase/firestore';
import { sanitizeAiError } from './lib/lastAiCall';

export const FIREBASE_CONFIG_KEYS = [
  'VITE_FIREBASE_API_KEY',
  'VITE_FIREBASE_AUTH_DOMAIN',
  'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_STORAGE_BUCKET',
  'VITE_FIREBASE_MESSAGING_SENDER_ID',
  'VITE_FIREBASE_APP_ID',
] as const;

export const ALL_PORTER_CONFIG_KEYS = [
  ...FIREBASE_CONFIG_KEYS,
  'VITE_APPCHECK_SITE_KEY',
  'VITE_APPCHECK_DEBUG',
] as const;

export type PorterConfigKey = (typeof ALL_PORTER_CONFIG_KEYS)[number];
export type ValueSource = 'build' | 'server' | 'missing';
export type AppCheckDebugMode = 'true flag' | 'token string' | 'off';

export interface FirebaseDebugInfo {
  apiKeyPresent: boolean;
  apiKeyPrefix: string | null;
  projectId: string | null;
  authDomainPresent: boolean;
  storageBucketPresent: boolean;
  messagingSenderIdPresent: boolean;
  appIdPresent: boolean;
  appCheckSiteKeyPresent: boolean;
  appCheckDebugPresent: boolean;
  appCheckDebugMode: AppCheckDebugMode;
  sources: Record<PorterConfigKey, ValueSource>;
  isFirebaseConfigured: boolean;
  appNull: boolean;
  aiNull: boolean;
  appCheckState: string;
  missingPlainWords: string[];
}

export interface InitFirebaseResult {
  app: FirebaseApp | null;
  ai: AI | null;
  db: Firestore | null;
  auth: Auth | null;
  appCheck: AppCheck | null;
  appCheckState: string;
  sources: Record<PorterConfigKey, ValueSource>;
  isFirebaseConfigured: boolean;
  debugInfo: FirebaseDebugInfo;
}

let memoizedInitPromise: Promise<InitFirebaseResult> | null = null;
let lastResolvedState: InitFirebaseResult | null = null;
let lastFirebaseErrorMessage: string | null = null;

function cleanString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readBuildConfig(): Record<PorterConfigKey, string> {
  try {
    const hasMetaEnv =
      typeof import.meta !== 'undefined' &&
      typeof import.meta.env === 'object' &&
      import.meta.env !== null;

    if (!hasMetaEnv) {
      return {
        VITE_FIREBASE_API_KEY: '',
        VITE_FIREBASE_AUTH_DOMAIN: '',
        VITE_FIREBASE_PROJECT_ID: '',
        VITE_FIREBASE_STORAGE_BUCKET: '',
        VITE_FIREBASE_MESSAGING_SENDER_ID: '',
        VITE_FIREBASE_APP_ID: '',
        VITE_APPCHECK_SITE_KEY: '',
        VITE_APPCHECK_DEBUG: '',
      };
    }

    return {
      VITE_FIREBASE_API_KEY: cleanString(import.meta.env.VITE_FIREBASE_API_KEY),
      VITE_FIREBASE_AUTH_DOMAIN: cleanString(import.meta.env.VITE_FIREBASE_AUTH_DOMAIN),
      VITE_FIREBASE_PROJECT_ID: cleanString(import.meta.env.VITE_FIREBASE_PROJECT_ID),
      VITE_FIREBASE_STORAGE_BUCKET: cleanString(import.meta.env.VITE_FIREBASE_STORAGE_BUCKET),
      VITE_FIREBASE_MESSAGING_SENDER_ID: cleanString(
        import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID
      ),
      VITE_FIREBASE_APP_ID: cleanString(import.meta.env.VITE_FIREBASE_APP_ID),
      VITE_APPCHECK_SITE_KEY: cleanString(import.meta.env.VITE_APPCHECK_SITE_KEY),
      VITE_APPCHECK_DEBUG: cleanString(import.meta.env.VITE_APPCHECK_DEBUG),
    };
  } catch {
    return {
      VITE_FIREBASE_API_KEY: '',
      VITE_FIREBASE_AUTH_DOMAIN: '',
      VITE_FIREBASE_PROJECT_ID: '',
      VITE_FIREBASE_STORAGE_BUCKET: '',
      VITE_FIREBASE_MESSAGING_SENDER_ID: '',
      VITE_FIREBASE_APP_ID: '',
      VITE_APPCHECK_SITE_KEY: '',
      VITE_APPCHECK_DEBUG: '',
    };
  }
}

async function fetchServerConfig(): Promise<Partial<Record<PorterConfigKey, string>>> {
  try {
    if (typeof fetch !== 'function') {
      return {};
    }
    const response = await fetch('/__porter_config', { cache: 'no-store' });
    if (!response || !response.ok) {
      return {};
    }
    const data = (await response.json()) as Record<string, unknown>;
    if (!data || typeof data !== 'object') {
      return {};
    }
    const out: Partial<Record<PorterConfigKey, string>> = {};
    for (const key of ALL_PORTER_CONFIG_KEYS) {
      const val = cleanString(data[key]);
      if (val) {
        out[key] = val;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function resolveDebugMode(debugValue: string): AppCheckDebugMode {
  if (!debugValue || debugValue.toLowerCase() === 'false') {
    return 'off';
  }
  if (debugValue.toLowerCase() === 'true') {
    return 'true flag';
  }
  return 'token string';
}

function buildMissingPlainWords(
  values: Record<PorterConfigKey, string>,
  sources: Record<PorterConfigKey, ValueSource>
): string[] {
  const labels: Array<{ key: PorterConfigKey; name: string }> = [
    { key: 'VITE_FIREBASE_API_KEY', name: 'Firebase API key' },
    { key: 'VITE_FIREBASE_AUTH_DOMAIN', name: 'Firebase auth domain' },
    { key: 'VITE_FIREBASE_PROJECT_ID', name: 'Firebase project ID' },
    { key: 'VITE_FIREBASE_STORAGE_BUCKET', name: 'Firebase storage bucket' },
    { key: 'VITE_FIREBASE_MESSAGING_SENDER_ID', name: 'Firebase messaging sender ID' },
    { key: 'VITE_FIREBASE_APP_ID', name: 'Firebase app ID' },
    { key: 'VITE_APPCHECK_SITE_KEY', name: 'App Check site key' },
    { key: 'VITE_APPCHECK_DEBUG', name: 'App Check debug setting' },
  ];

  const missing: string[] = [];
  for (const item of labels) {
    if (!values[item.key] || sources[item.key] === 'missing') {
      missing.push(`${item.name} (${item.key})`);
    }
  }
  return missing;
}

function buildDebugInfo(
  values: Record<PorterConfigKey, string>,
  sources: Record<PorterConfigKey, ValueSource>,
  appInstance: FirebaseApp | null,
  aiInstance: AI | null,
  appCheckState: string
): FirebaseDebugInfo {
  const apiKey = values.VITE_FIREBASE_API_KEY;
  const projectId = values.VITE_FIREBASE_PROJECT_ID;
  const debugMode = resolveDebugMode(values.VITE_APPCHECK_DEBUG);
  const configured = appInstance !== null && aiInstance !== null;

  return {
    apiKeyPresent: apiKey.length > 0,
    apiKeyPrefix: apiKey.length > 0 ? apiKey.slice(0, 4) : null,
    projectId: projectId.length > 0 ? projectId : null,
    authDomainPresent: values.VITE_FIREBASE_AUTH_DOMAIN.length > 0,
    storageBucketPresent: values.VITE_FIREBASE_STORAGE_BUCKET.length > 0,
    messagingSenderIdPresent: values.VITE_FIREBASE_MESSAGING_SENDER_ID.length > 0,
    appIdPresent: values.VITE_FIREBASE_APP_ID.length > 0,
    appCheckSiteKeyPresent: values.VITE_APPCHECK_SITE_KEY.length > 0,
    appCheckDebugPresent: values.VITE_APPCHECK_DEBUG.length > 0,
    appCheckDebugMode: debugMode,
    sources: { ...sources },
    isFirebaseConfigured: configured,
    appNull: appInstance === null,
    aiNull: aiInstance === null,
    appCheckState,
    missingPlainWords: buildMissingPlainWords(values, sources),
  };
}

export function setLastFirebaseError(err: unknown): void {
  if (err === null || err === undefined) {
    lastFirebaseErrorMessage = null;
    return;
  }
  if (typeof err === 'string') {
    lastFirebaseErrorMessage = err;
    return;
  }
  if (err instanceof Error) {
    lastFirebaseErrorMessage = err.message;
    return;
  }
  lastFirebaseErrorMessage = String(err);
}

export function getLastFirebaseError(): string | null {
  return lastFirebaseErrorMessage;
}

export function getCachedFirebaseState(): InitFirebaseResult | null {
  return lastResolvedState;
}

export function resetFirebaseForTests(): void {
  memoizedInitPromise = null;
  lastResolvedState = null;
  lastFirebaseErrorMessage = null;
}

async function performInit(
  envOverride?: Partial<Record<PorterConfigKey, string>>
): Promise<InitFirebaseResult> {
  const buildValues = readBuildConfig();
  const values: Record<PorterConfigKey, string> = { ...buildValues };
  const sources: Record<PorterConfigKey, ValueSource> = {
    VITE_FIREBASE_API_KEY: buildValues.VITE_FIREBASE_API_KEY ? 'build' : 'missing',
    VITE_FIREBASE_AUTH_DOMAIN: buildValues.VITE_FIREBASE_AUTH_DOMAIN ? 'build' : 'missing',
    VITE_FIREBASE_PROJECT_ID: buildValues.VITE_FIREBASE_PROJECT_ID ? 'build' : 'missing',
    VITE_FIREBASE_STORAGE_BUCKET: buildValues.VITE_FIREBASE_STORAGE_BUCKET ? 'build' : 'missing',
    VITE_FIREBASE_MESSAGING_SENDER_ID: buildValues.VITE_FIREBASE_MESSAGING_SENDER_ID
      ? 'build'
      : 'missing',
    VITE_FIREBASE_APP_ID: buildValues.VITE_FIREBASE_APP_ID ? 'build' : 'missing',
    VITE_APPCHECK_SITE_KEY: buildValues.VITE_APPCHECK_SITE_KEY ? 'build' : 'missing',
    VITE_APPCHECK_DEBUG: buildValues.VITE_APPCHECK_DEBUG ? 'build' : 'missing',
  };

  if (envOverride) {
    for (const key of ALL_PORTER_CONFIG_KEYS) {
      if (key in envOverride) {
        const val = cleanString(envOverride[key]);
        values[key] = val;
        sources[key] = val ? 'build' : 'missing';
      }
    }
  } else {
    const needsServerFallback = ALL_PORTER_CONFIG_KEYS.some((key) => !values[key]);
    if (needsServerFallback) {
      const serverValues = await fetchServerConfig();
      for (const key of ALL_PORTER_CONFIG_KEYS) {
        if (!values[key] && serverValues[key]) {
          values[key] = serverValues[key]!;
          sources[key] = 'server';
        }
      }
    }
  }

  let appInstance: FirebaseApp | null = null;
  let aiInstance: AI | null = null;
  let dbInstance: Firestore | null = null;
  let authInstance: Auth | null = null;
  let appCheckInstance: AppCheck | null = null;
  let appCheckState = 'skipped: Firebase config missing';

  try {
    const hasAllSixFirebaseKeys = FIREBASE_CONFIG_KEYS.every(
      (key) => values[key].length > 0
    );

    if (!hasAllSixFirebaseKeys) {
      setLastFirebaseError("AI isn't configured");
      const debugInfo = buildDebugInfo(values, sources, null, null, appCheckState);
      const result: InitFirebaseResult = {
        app: null,
        ai: null,
        db: null,
        auth: null,
        appCheck: null,
        appCheckState,
        sources,
        isFirebaseConfigured: false,
        debugInfo,
      };
      lastResolvedState = result;
      return result;
    }

    const firebaseConfig = {
      apiKey: values.VITE_FIREBASE_API_KEY,
      authDomain: values.VITE_FIREBASE_AUTH_DOMAIN,
      projectId: values.VITE_FIREBASE_PROJECT_ID,
      storageBucket: values.VITE_FIREBASE_STORAGE_BUCKET,
      messagingSenderId: values.VITE_FIREBASE_MESSAGING_SENDER_ID,
      appId: values.VITE_FIREBASE_APP_ID,
    };

    const existingApps = getApps();
    appInstance =
      existingApps && existingApps.length > 0
        ? existingApps[0]
        : initializeApp(firebaseConfig);

    // App Check debug token MUST be set before initializeAppCheck
    const debugVal = values.VITE_APPCHECK_DEBUG;
    const debugMode = resolveDebugMode(debugVal);
    if (debugMode !== 'off') {
      const globalTarget = (
        typeof self !== 'undefined' ? self : globalThis
      ) as unknown as {
        FIREBASE_APPCHECK_DEBUG_TOKEN?: boolean | string;
      };
      globalTarget.FIREBASE_APPCHECK_DEBUG_TOKEN =
        debugMode === 'true flag' ? true : debugVal;
    }

    const siteKey = values.VITE_APPCHECK_SITE_KEY;
    if (siteKey.length > 0) {
      try {
        appCheckInstance = initializeAppCheck(appInstance, {
          provider: new ReCaptchaEnterpriseProvider(siteKey),
          isTokenAutoRefreshEnabled: true,
        });
        appCheckState = 'active';
      } catch (appCheckErr) {
        console.error('Firebase App Check initialization failed:', appCheckErr);
        setLastFirebaseError(appCheckErr);
        appCheckInstance = null;
        appCheckState =
          appCheckErr instanceof Error
            ? `error: ${appCheckErr.message}`
            : `error: ${String(appCheckErr)}`;
      }
    } else {
      appCheckState = 'skipped: no site key';
    }

    if (appInstance !== null) {
      aiInstance = getAI(appInstance, { backend: new GoogleAIBackend() });
      try {
        dbInstance = getFirestore(appInstance);
      } catch {
        dbInstance = null;
      }
      try {
        authInstance = getAuth(appInstance);
      } catch {
        authInstance = null;
      }
    }
  } catch (err) {
    console.error('Firebase initialization failed:', err);
    setLastFirebaseError(err);
    appInstance = null;
    aiInstance = null;
    dbInstance = null;
    authInstance = null;
    appCheckInstance = null;
    appCheckState =
      err instanceof Error ? `error: ${err.message}` : `error: ${String(err)}`;
  }

  const debugInfo = buildDebugInfo(
    values,
    sources,
    appInstance,
    aiInstance,
    appCheckState
  );
  const result: InitFirebaseResult = {
    app: appInstance,
    ai: aiInstance,
    db: dbInstance,
    auth: authInstance,
    appCheck: appCheckInstance,
    appCheckState,
    sources,
    isFirebaseConfigured: appInstance !== null && aiInstance !== null,
    debugInfo,
  };
  lastResolvedState = result;
  return result;
}

export async function initFirebase(options?: {
  envOverride?: Partial<Record<PorterConfigKey, string>>;
}): Promise<InitFirebaseResult> {
  if (options?.envOverride) {
    return performInit(options.envOverride);
  }
  if (!memoizedInitPromise) {
    memoizedInitPromise = performInit().catch((err) => {
      console.error('initFirebase unexpected error:', err);
      const emptyValues: Record<PorterConfigKey, string> = {
        VITE_FIREBASE_API_KEY: '',
        VITE_FIREBASE_AUTH_DOMAIN: '',
        VITE_FIREBASE_PROJECT_ID: '',
        VITE_FIREBASE_STORAGE_BUCKET: '',
        VITE_FIREBASE_MESSAGING_SENDER_ID: '',
        VITE_FIREBASE_APP_ID: '',
        VITE_APPCHECK_SITE_KEY: '',
        VITE_APPCHECK_DEBUG: '',
      };
      const emptySources: Record<PorterConfigKey, ValueSource> = {
        VITE_FIREBASE_API_KEY: 'missing',
        VITE_FIREBASE_AUTH_DOMAIN: 'missing',
        VITE_FIREBASE_PROJECT_ID: 'missing',
        VITE_FIREBASE_STORAGE_BUCKET: 'missing',
        VITE_FIREBASE_MESSAGING_SENDER_ID: 'missing',
        VITE_FIREBASE_APP_ID: 'missing',
        VITE_APPCHECK_SITE_KEY: 'missing',
        VITE_APPCHECK_DEBUG: 'missing',
      };
      const fallbackResult: InitFirebaseResult = {
        app: null,
        ai: null,
        db: null,
        auth: null,
        appCheck: null,
        appCheckState: 'error: init failed',
        sources: emptySources,
        isFirebaseConfigured: false,
        debugInfo: buildDebugInfo(
          emptyValues,
          emptySources,
          null,
          null,
          'error: init failed'
        ),
      };
      lastResolvedState = fallbackResult;
      return fallbackResult;
    });
  }
  return memoizedInitPromise;
}

export async function ensureFirestoreAuthUser(): Promise<string | null> {
  try {
    const fb = await initFirebase();
    if (!fb.auth) return null;
    if (fb.auth.currentUser?.uid) {
      return fb.auth.currentUser.uid;
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return null;
    }
    const cred = await signInAnonymously(fb.auth);
    return cred.user?.uid ?? null;
  } catch {
    return null;
  }
}

export async function testAppCheckToken(): Promise<{
  ok: boolean;
  error: string | null;
}> {
  try {
    const fb = await initFirebase();
    if (!fb.appCheck) {
      return {
        ok: false,
        error: fb.appCheckState || 'App Check is not initialized',
      };
    }
    const tokenResult = (await getFirebaseAppCheckToken(fb.appCheck, false)) as {
      token?: string;
      error?: unknown;
    };
    if (tokenResult?.error) {
      return {
        ok: false,
        error: sanitizeAiError(tokenResult.error),
      };
    }
    if (!tokenResult?.token) {
      return {
        ok: false,
        error: 'App Check returned an empty token',
      };
    }
    return {
      ok: true,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      error: sanitizeAiError(err),
    };
  }
}
