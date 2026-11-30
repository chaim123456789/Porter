import React, { useEffect, useState } from 'react';
import {
  BellOff,
  Bug,
  ChevronDown,
  ChevronRight,
  FlaskConical,
  Globe,
  Info,
  RefreshCw,
  Smartphone,
  Sun,
  Trash2,
  User,
  X,
} from 'lucide-react';
import {
  SUPPORTED_LANGUAGES,
  type EngineId,
  type NanoStatus,
  type SupportedLanguage,
  type TripBundle,
  type TripPlan,
} from '../types';
import type { FirebaseDebugInfo } from '../firebase';
import type { CloudAttemptEvent } from '../engine/firebaseEngine';
import {
  getLastAiCall,
  getLastTripCall,
  subscribeLastAiCall,
  subscribeLastTripCall,
  type LastAiCallRecord,
  type LastTripCallRecord,
} from '../lib/lastAiCall';
import { formatUpdatedAge, usePWAInstall } from '../lib/pwa';
import { getEngineBadgeText } from './EngineBadge';

declare const __PORTER_BUILD_STAMP__: string | undefined;

interface CloudTestState {
  running: boolean;
  appCheck: { ok: boolean; error: string | null } | null;
  attempts: CloudAttemptEvent[];
  finalOutcome: {
    ok: boolean;
    model: string | null;
    grounded: boolean | null;
    groundingChunksCount: number;
    rawError: string | null;
  } | null;
}

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  nanoStatus: NanoStatus;
  isTouchPhone: boolean;
  isFirebaseConfigured: boolean;
  debugInfo: FirebaseDebugInfo | null;
  defaultOpenDebug?: boolean;
  activeEngine: EngineId | null;
  lastFirebaseError: string | null;
  plan: TripPlan | null;
  bundle: TripBundle | null;
  isOnline: boolean;
  bundleLoadingStatus: string | null;
  onRedownloadBundle: () => void;
  language: SupportedLanguage;
  onChangeLanguage: (lang: SupportedLanguage) => void;
  quietHours: boolean;
  onToggleQuietHours: () => void;
  onTestCancelledTrain: () => void;
  onClearPlan: () => void;
}

const CONTACT_STORAGE_KEY = 'porter_user_contact_v1';

function loadSavedContact(): { phone: string; email: string } {
  try {
    const raw = window.localStorage.getItem(CONTACT_STORAGE_KEY);
    if (!raw) return { phone: '', email: '' };
    const parsed = JSON.parse(raw) as { phone?: unknown; email?: unknown };
    return {
      phone: typeof parsed.phone === 'string' ? parsed.phone : '',
      email: typeof parsed.email === 'string' ? parsed.email : '',
    };
  } catch {
    return { phone: '', email: '' };
  }
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  onClose,
  nanoStatus,
  isTouchPhone,
  isFirebaseConfigured,
  debugInfo,
  defaultOpenDebug,
  activeEngine,
  lastFirebaseError,
  plan,
  bundle,
  isOnline,
  bundleLoadingStatus,
  onRedownloadBundle,
  language,
  onChangeLanguage,
  quietHours,
  onToggleQuietHours,
  onTestCancelledTrain,
  onClearPlan,
}) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);
  const [showLimits, setShowLimits] = useState(false);
  const [showDeveloper, setShowDeveloper] = useState(Boolean(defaultOpenDebug));
  const [showDebug, setShowDebug] = useState(Boolean(defaultOpenDebug));
  const [urlHasDebug, setUrlHasDebug] = useState<boolean>(() =>
    typeof window !== 'undefined' && window.location.hash.toLowerCase().includes('#debug')
  );
  const [offlineTestRunning, setOfflineTestRunning] = useState(false);
  const [offlineTestReport, setOfflineTestReport] = useState<string | null>(null);
  const [lastAiCall, setLastAiCall] = useState<LastAiCallRecord | null>(() => getLastAiCall());
  const [lastTripCall, setLastTripCall] = useState<LastTripCallRecord | null>(() => getLastTripCall());
  const [searchEnabled, setSearchEnabled] = useState<boolean | null>(null);
  const [cloudTest, setCloudTest] = useState<CloudTestState | null>(null);
  const [contactPhone, setContactPhone] = useState<string>(() => loadSavedContact().phone);
  const [contactEmail, setContactEmail] = useState<string>(() => loadSavedContact().email);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const persistContact = (nextPhone: string, nextEmail: string) => {
    try {
      window.localStorage.setItem(
        CONTACT_STORAGE_KEY,
        JSON.stringify({ phone: nextPhone, email: nextEmail })
      );
    } catch {
      // Ignore storage errors
    }
  };

  useEffect(() => {
    setLastAiCall(getLastAiCall());
    setLastTripCall(getLastTripCall());
    const unsubAi = subscribeLastAiCall((rec) => {
      setLastAiCall(rec);
    });
    const unsubTrip = subscribeLastTripCall((rec) => {
      setLastTripCall(rec);
    });
    return () => {
      unsubAi();
      unsubTrip();
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncHash = () => {
      setUrlHasDebug(window.location.hash.toLowerCase().includes('#debug'));
    };
    syncHash();
    window.addEventListener('hashchange', syncHash);
    return () => window.removeEventListener('hashchange', syncHash);
  }, [open]);

  useEffect(() => {
    if (open && defaultOpenDebug) {
      setShowDeveloper(true);
      setShowDebug(true);
    } else if (!open) {
      setShowDeveloper(false);
      setConfirmDeleteOpen(false);
    }
  }, [open, defaultOpenDebug]);

  useEffect(() => {
    if (!open || searchEnabled !== null) return;
    let cancelled = false;
    import('../engine/firebaseEngine')
      .then((mod) => {
        if (!cancelled) {
          setSearchEnabled(Boolean(mod.SEARCH_ENABLED));
        }
      })
      .catch(() => {
        // Ignore lazy-load failure
      });
    return () => {
      cancelled = true;
    };
  }, [open, searchEnabled]);

  if (!open) return null;

  const hasPlan = Boolean(plan);
  const nanoLine =
    nanoStatus === 'ready'
      ? getEngineBadgeText('nano')
      : nanoStatus === 'checking'
        ? 'Checking on-device Nano via Firebase AI Logic…'
        : 'Offline mode — Nano on desktop';

  const handleRunFirebaseOfflineTest = async () => {
    setOfflineTestRunning(true);
    setOfflineTestReport(null);

    let networkCalls = 0;
    const originalFetch = window.fetch.bind(window);
    window.fetch = (async (...args: Parameters<typeof fetch>) => {
      networkCalls += 1;
      return originalFetch(...args);
    }) as typeof fetch;

    try {
      const { runNanoTinyOnDeviceTest } = await import('../engine/firebaseEngine');
      const res = await runNanoTinyOnDeviceTest();
      if (res.ok) {
        setOfflineTestReport(
          `Result: ${res.answer} · ${res.durationMs}ms · Network requests: ${networkCalls}`
        );
      } else {
        setOfflineTestReport(
          `Failed (${res.durationMs}ms) · Network requests: ${networkCalls} · Error: ${res.rawError ?? 'Unknown error'}`
        );
      }
    } catch (err) {
      setOfflineTestReport(
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      window.fetch = originalFetch;
      setOfflineTestRunning(false);
    }
  };

  const handleRunCloudTest = async () => {
    setCloudTest({
      running: true,
      appCheck: null,
      attempts: [],
      finalOutcome: null,
    });

    try {
      const { testAppCheckToken } = await import('../firebase');
      const appCheckRes = await testAppCheckToken();
      setCloudTest((prev) =>
        prev
          ? {
              ...prev,
              appCheck: appCheckRes,
            }
          : prev
      );

      const { testCloudModelChain } = await import('../engine/firebaseEngine');

      const chainRes = await testCloudModelChain({
        onAttempt: (event) => {
          setCloudTest((prev) => {
            if (!prev) return prev;
            const existingIdx = prev.attempts.findIndex(
              (a) => a.overallAttempt === event.overallAttempt
            );
            const nextAttempts =
              existingIdx >= 0
                ? prev.attempts.map((a, idx) => (idx === existingIdx ? event : a))
                : [...prev.attempts, event];
            return {
              ...prev,
              attempts: nextAttempts,
            };
          });
        },
      });

      setCloudTest((prev) =>
        prev
          ? {
              ...prev,
              finalOutcome: {
                ok: chainRes.ok,
                model: chainRes.model,
                grounded: chainRes.grounded,
                groundingChunksCount: chainRes.groundingChunksCount,
                rawError: chainRes.rawError,
              },
            }
          : prev
      );
    } finally {
      setCloudTest((prev) => (prev ? { ...prev, running: false } : prev));
    }
  };

  const buildStamp =
    typeof __PORTER_BUILD_STAMP__ !== 'undefined' && __PORTER_BUILD_STAMP__
      ? __PORTER_BUILD_STAMP__
      : 'local';

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/45"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="max-h-[90vh] w-full max-w-[520px] overflow-y-auto rounded-t-3xl border border-slate-200 bg-white p-5 shadow-xl">
        <div
          className="mx-auto mb-3 h-1.5 w-10 rounded-full bg-slate-300"
          aria-hidden="true"
        />

        <div className="flex items-center justify-between border-b border-slate-100 pb-3">
          <h2 id="settings-title" className="text-base font-bold text-slate-900">
            Porter settings
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <div className="mt-4 space-y-4 text-sm text-slate-700">
          {/* 1. Appearance */}
          <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-3.5">
            <p className="flex items-center gap-2 font-semibold text-slate-900">
              <Sun className="h-4 w-4 text-[#0F766E]" aria-hidden="true" />
              <span>Appearance</span>
            </p>
            <div className="space-y-1.5">
              <p className="text-xs font-semibold text-slate-700">Theme</p>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  aria-pressed={true}
                  className="inline-flex min-h-[44px] items-center justify-center rounded-xl border-2 border-[#0F766E] bg-white px-3 py-2 text-sm font-semibold text-[#0F766E]"
                >
                  Light
                </button>
                <button
                  type="button"
                  disabled
                  aria-disabled="true"
                  className="inline-flex min-h-[44px] cursor-not-allowed flex-col items-center justify-center rounded-xl border border-slate-200 bg-slate-100 px-3 py-1.5 text-slate-400"
                >
                  <span className="text-sm font-semibold">Dark</span>
                  <span className="text-[11px] font-medium">coming soon</span>
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-slate-200 pt-3">
              <div className="space-y-0.5">
                <p className="flex items-center gap-2 font-semibold text-slate-900">
                  <BellOff className="h-4 w-4 text-[#0F766E]" aria-hidden="true" />
                  <span>Quiet hours</span>
                </p>
                <p className="text-xs text-slate-600">
                  No pop-ups or extra banners — only the answer card.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={quietHours}
                aria-label="Quiet hours"
                onClick={onToggleQuietHours}
                className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0F766E] ${
                  quietHours ? 'bg-[#0F766E]' : 'bg-slate-300'
                }`}
              >
                <span
                  className={`inline-block h-5 w-5 rounded-full bg-white shadow-xs transition-transform ${
                    quietHours ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          </div>

          {/* 2. Language */}
          <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3.5">
            <label
              htmlFor="settings-language"
              className="flex items-center gap-2 font-semibold text-slate-900"
            >
              <Globe className="h-4 w-4 text-[#0F766E]" aria-hidden="true" />
              <span>Language</span>
            </label>
            <select
              id="settings-language"
              value={language}
              onChange={(e) => onChangeLanguage(e.target.value as SupportedLanguage)}
              className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-900 focus:border-[#0F766E] focus:outline-none focus:ring-2 focus:ring-[#0F766E]/20"
            >
              {SUPPORTED_LANGUAGES.map((lang) => (
                <option key={lang} value={lang}>
                  {lang}
                </option>
              ))}
            </select>
            <p className="text-xs text-slate-500">
              Translates the answer card and route titles. Numbers, prices, phones, and addresses stay unchanged.
            </p>
            <p className="text-xs text-slate-500">More languages coming soon.</p>
          </div>

          {/* 4. Account */}
          <div className="space-y-1.5 rounded-xl border border-slate-200 bg-slate-50 p-3.5">
            <p className="flex items-center gap-2 font-semibold text-slate-900">
              <User className="h-4 w-4 text-[#0F766E]" aria-hidden="true" />
              <span>Account</span>
            </p>
            <p className="text-xs text-slate-600">
              Accounts are coming in the full app. No login is needed to try Porter.
            </p>
          </div>

          {/* 5. Trip info */}
          <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50 p-3.5">
            <p className="font-semibold text-slate-900">Trip info</p>
            {(() => {
              const lastUpdatedIso = bundle?.lastUpdated ?? plan?.lastUpdated ?? null;
              const updatedAge = formatUpdatedAge(lastUpdatedIso);
              let formattedTime: string | null = null;
              if (lastUpdatedIso) {
                const parsed = Date.parse(lastUpdatedIso);
                if (!Number.isNaN(parsed)) {
                  formattedTime = new Date(parsed).toLocaleString([], {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  });
                }
              }
              return (
                <p className="text-xs text-slate-600">
                  {hasPlan
                    ? `Last updated: ${updatedAge ?? 'just now'}${formattedTime ? ` (${formattedTime})` : ''}`
                    : 'No saved trip on this device yet.'}
                </p>
              );
            })()}
            {bundleLoadingStatus && (
              <p className="text-xs font-medium text-[#0F766E]" role="status">
                {bundleLoadingStatus}
              </p>
            )}
            <div className="space-y-2">
              <button
                type="button"
                disabled={!hasPlan || !isOnline || Boolean(bundleLoadingStatus)}
                onClick={() => onRedownloadBundle()}
                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-900 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
              >
                <RefreshCw
                  className={`h-4 w-4 text-[#0F766E] ${bundleLoadingStatus ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>{bundleLoadingStatus ? 'Refreshing trip info…' : 'Re-download Trip Info'}</span>
              </button>
              <button
                type="button"
                disabled={!hasPlan}
                onClick={() => setConfirmDeleteOpen(true)}
                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-red-600"
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                <span>Delete trip</span>
              </button>
              <button
                type="button"
                disabled={!hasPlan}
                onClick={() => setConfirmDeleteOpen(true)}
                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-red-600"
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                <span>Clear saved trip</span>
              </button>
            </div>
          </div>

          {/* 6. Install to home screen */}
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5">
            <p className="flex items-center gap-2 font-semibold text-slate-900">
              <Smartphone className="h-4 w-4 text-[#0F766E]" aria-hidden="true" />
              <span>Install to home screen</span>
            </p>
            <p className="mt-1 text-xs text-slate-600">
              {isInstalled
                ? 'Porter is saved on your home screen for quick access, even offline.'
                : 'Open Porter directly from your home screen or desktop, even offline.'}
            </p>
            {!isInstalled && isInstallable && (
              <button
                type="button"
                onClick={() => void install()}
                className="mt-3 inline-flex min-h-[44px] w-full items-center justify-center rounded-lg bg-[#0F766E] px-4 py-2 text-sm font-semibold text-white hover:bg-teal-800"
              >
                Install Porter
              </button>
            )}
            {!isInstalled && !isInstallable && isIOS && (
              <div className="mt-2">
                <button
                  type="button"
                  onClick={() => setShowIOSGuide((v) => !v)}
                  className="inline-flex min-h-[44px] w-full items-center justify-center rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-100"
                >
                  How to add on iPhone or iPad
                </button>
                {showIOSGuide && (
                  <p className="mt-2 text-xs leading-relaxed text-slate-600">
                    1. Tap the <strong>Share</strong> button in Safari.
                    <br />
                    2. Scroll down and tap <strong>Add to Home Screen</strong>.
                  </p>
                )}
              </div>
            )}
          </div>

          {/* 7. About */}
          <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <p className="font-semibold text-slate-900">About Porter</p>
              <span className="font-mono text-[11px] text-slate-500">Build {buildStamp}</span>
            </div>
            <p className="rounded-lg border border-teal-200 bg-teal-50/70 px-3 py-2 text-xs font-medium text-slate-800 break-words">
              Porter in your pocket · Your full arrival plan, online or offline
            </p>
            <p className="text-xs text-slate-600">
              On-device AI (Gemini Nano) runs on desktop Chrome. Phones use the cloud and your saved trip.
            </p>
            <p className="text-xs text-slate-500">
              Voice input: Chrome&apos;s built-in speech recognition needs an internet connection.
            </p>
            {!isTouchPhone && (
              <div className="space-y-0.5 border-t border-slate-200 pt-2 text-xs">
                <p className="font-semibold text-slate-800">On-device AI</p>
                <p className="text-slate-600">{nanoLine}</p>
              </div>
            )}
          </div>

          {/* 8. Developer (always shown at bottom, collapsed by default; expanded on /#debug) */}
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5">
            <button
              type="button"
              onClick={() => setShowDeveloper((v) => !v)}
              aria-expanded={showDeveloper}
              className="flex min-h-[44px] w-full items-center justify-between text-left font-semibold text-slate-900"
            >
              <span className="inline-flex items-center gap-2">
                <Bug className="h-4 w-4 text-[#0F766E]" aria-hidden="true" />
                <span>Developer (hybrid AI status)</span>
              </span>
              {showDeveloper ? (
                <ChevronDown className="h-4 w-4 text-slate-500" aria-hidden="true" />
              ) : (
                <ChevronRight className="h-4 w-4 text-slate-500" aria-hidden="true" />
              )}
            </button>

            {showDeveloper && (
                <div className="mt-3 space-y-3 border-t border-slate-200 pt-3">
                  {/* #debug section + Test Cloud */}
                  <div className="rounded-xl border border-slate-200 bg-white p-3">
                    <button
                      type="button"
                      onClick={() => setShowDebug((v) => !v)}
                      aria-expanded={showDebug}
                      className="flex min-h-[36px] w-full items-center justify-between text-left font-semibold text-slate-900"
                    >
                      <span className="inline-flex items-center gap-2">
                        <Bug className="h-4 w-4 text-[#0F766E]" aria-hidden="true" />
                        <span>#debug</span>
                      </span>
                      <span className="text-xs font-medium text-[#0F766E]">
                        {showDebug ? 'Hide' : 'Show'}
                      </span>
                    </button>
                    {showDebug && (
                      <dl className="mt-2.5 space-y-1.5 border-t border-slate-200 pt-2.5 text-xs">
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">FIREBASE_API_KEY</dt>
                          <dd className="font-mono text-slate-900">
                            {debugInfo?.apiKeyPresent
                              ? `yes (${debugInfo.apiKeyPrefix ?? ''}…) · ${debugInfo.sources.VITE_FIREBASE_API_KEY}`
                              : `no · ${debugInfo?.sources.VITE_FIREBASE_API_KEY ?? 'missing'}`}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">PROJECT_ID</dt>
                          <dd className="font-mono text-slate-900">
                            {debugInfo?.projectId
                              ? `${debugInfo.projectId} · ${debugInfo.sources.VITE_FIREBASE_PROJECT_ID}`
                              : `missing · ${debugInfo?.sources.VITE_FIREBASE_PROJECT_ID ?? 'missing'}`}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">AUTH_DOMAIN</dt>
                          <dd className="font-mono text-slate-900">
                            {debugInfo?.authDomainPresent ? 'yes' : 'no'} ·{' '}
                            {debugInfo?.sources.VITE_FIREBASE_AUTH_DOMAIN ?? 'missing'}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">STORAGE_BUCKET</dt>
                          <dd className="font-mono text-slate-900">
                            {debugInfo?.storageBucketPresent ? 'yes' : 'no'} ·{' '}
                            {debugInfo?.sources.VITE_FIREBASE_STORAGE_BUCKET ?? 'missing'}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">MESSAGING_SENDER_ID</dt>
                          <dd className="font-mono text-slate-900">
                            {debugInfo?.messagingSenderIdPresent ? 'yes' : 'no'} ·{' '}
                            {debugInfo?.sources.VITE_FIREBASE_MESSAGING_SENDER_ID ?? 'missing'}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">APP_ID</dt>
                          <dd className="font-mono text-slate-900">
                            {debugInfo?.appIdPresent ? 'yes' : 'no'} ·{' '}
                            {debugInfo?.sources.VITE_FIREBASE_APP_ID ?? 'missing'}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">APPCHECK_SITE_KEY</dt>
                          <dd className="font-mono text-slate-900">
                            {debugInfo?.appCheckSiteKeyPresent ? 'yes' : 'no'} ·{' '}
                            {debugInfo?.sources.VITE_APPCHECK_SITE_KEY ?? 'missing'}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">APPCHECK_DEBUG</dt>
                          <dd className="font-mono text-slate-900">
                            {debugInfo?.appCheckDebugPresent ? 'yes' : 'no'} ({debugInfo?.appCheckDebugMode ?? 'off'}) ·{' '}
                            {debugInfo?.sources.VITE_APPCHECK_DEBUG ?? 'missing'}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">isFirebaseConfigured</dt>
                          <dd className="font-mono font-semibold text-slate-900">
                            {String(debugInfo?.isFirebaseConfigured ?? isFirebaseConfigured)}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">appNull</dt>
                          <dd className="font-mono text-slate-900">
                            {String(debugInfo?.appNull ?? true)}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">aiNull</dt>
                          <dd className="font-mono text-slate-900">
                            {String(debugInfo?.aiNull ?? true)}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">appCheckState</dt>
                          <dd className="font-mono text-right text-slate-900">
                            {debugInfo?.appCheckState ?? 'not initialized'}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">Engine source</dt>
                          <dd className="font-mono font-semibold text-slate-900">
                            {activeEngine ?? 'template'}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">Active badge</dt>
                          <dd className="text-right font-medium text-slate-800">
                            {getEngineBadgeText(activeEngine ?? 'template')}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">Backend</dt>
                          <dd className="font-mono text-slate-900">GoogleAIBackend</dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">Search</dt>
                          <dd className="font-mono text-slate-900">
                            {searchEnabled === null
                              ? 'checking…'
                              : searchEnabled
                                ? 'on'
                                : 'off (example mode)'}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">Nano status</dt>
                          <dd className="font-mono text-slate-800">{nanoStatus}</dd>
                        </div>
                        <div className="flex justify-between gap-2">
                          <dt className="text-slate-500">Nano available</dt>
                          <dd className="font-mono text-slate-800">
                            {!isTouchPhone && nanoStatus === 'ready' ? 'yes' : `no (${isTouchPhone ? 'phone' : nanoStatus})`}
                          </dd>
                        </div>
                        {debugInfo && debugInfo.missingPlainWords.length > 0 && (
                          <div className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-amber-950">
                            <dt className="font-semibold">Missing values</dt>
                            <dd className="mt-0.5 leading-relaxed">
                              {debugInfo.missingPlainWords.join(', ')}
                            </dd>
                          </div>
                        )}
                        <div className="pt-1">
                          <dt className="text-slate-500">Last Firebase error</dt>
                          <dd className="mt-0.5 break-words font-mono text-[11px] text-slate-700">
                            {lastFirebaseError ?? 'None'}
                          </dd>
                        </div>
                        <div className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2">
                          <dt className="font-semibold text-slate-700">Last trip call</dt>
                          <dd className="mt-1 space-y-0.5 font-mono text-[11px] text-slate-700">
                            {lastTripCall ? (
                              <>
                                <div>
                                  model: {lastTripCall.model} · grounded: {lastTripCall.grounded ? 'yes' : 'no'} · sources: {lastTripCall.sourcesCount} · {lastTripCall.ms}ms
                                </div>
                                {lastTripCall.attempts.map((item) => (
                                  <div
                                    key={item.attempt}
                                    className={`break-words ${
                                      item.outcome === 'success' ? 'text-teal-800' : 'text-red-700'
                                    }`}
                                  >
                                    Attempt {item.attempt}: {item.model} · {item.ms}ms · {item.outcome} · {item.answerChars} chars
                                  </div>
                                ))}
                                {lastTripCall.rawError && (
                                  <div className="break-words text-red-700">
                                    error: {lastTripCall.rawError}
                                  </div>
                                )}
                              </>
                            ) : (
                              <div>None</div>
                            )}
                          </dd>
                        </div>
                        <div className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2">
                          <dt className="font-semibold text-slate-700">Last AI call</dt>
                          <dd className="mt-1 space-y-0.5 font-mono text-[11px] text-slate-700">
                            {lastAiCall ? (
                              <>
                                <div>
                                  first asked: {lastAiCall.firstEngineAsked ?? (lastAiCall.nanoTriedFirst ? 'Nano' : lastAiCall.source)} · nano ready:{' '}
                                  {typeof lastAiCall.nanoReady === 'boolean'
                                    ? lastAiCall.nanoReady
                                      ? 'yes'
                                      : 'no'
                                    : 'n/a'} · nano passed checks:{' '}
                                  {lastAiCall.nanoPassedChecks === true
                                    ? 'yes'
                                    : lastAiCall.nanoPassedChecks === false
                                      ? 'no'
                                      : 'n/a'}
                                </div>
                                <div>
                                  shown engine:{' '}
                                  {lastAiCall.source === 'Cloud'
                                    ? getEngineBadgeText('cloud')
                                    : lastAiCall.source === 'Nano'
                                      ? getEngineBadgeText('nano', {
                                          offline: Boolean(lastAiCall.offline),
                                        })
                                      : getEngineBadgeText('template')}{' '}
                                  · model: {lastAiCall.model} · attempts: {lastAiCall.attempts ?? 1}
                                </div>
                                <div>
                                  result: {lastAiCall.ok ? 'success' : 'failure'} · time: {lastAiCall.time}
                                </div>
                                <div>
                                  nano duration:{' '}
                                  {typeof lastAiCall.nanoDurationMs === 'number'
                                    ? `${lastAiCall.nanoDurationMs}ms`
                                    : 'n/a'}{' '}
                                  · nano context:{' '}
                                  {typeof lastAiCall.nanoContextChars === 'number'
                                    ? `${lastAiCall.nanoContextChars} chars`
                                    : 'n/a'}
                                </div>
                                <div>
                                  nano rejected by: {lastAiCall.nanoRejectionReason ?? 'none'}
                                </div>
                                <div>
                                  nano tried first:{' '}
                                  {typeof lastAiCall.nanoTriedFirst === 'boolean'
                                    ? lastAiCall.nanoTriedFirst
                                      ? 'yes'
                                      : 'no'
                                    : 'n/a'}
                                  {lastAiCall.cloudReason
                                    ? ` · why cloud: ${lastAiCall.cloudReason}`
                                    : ''}
                                </div>
                                {lastAiCall.rawError && (
                                  <div className="break-words text-red-700">
                                    rawError: {lastAiCall.rawError}
                                  </div>
                                )}
                              </>
                            ) : (
                              <div>None</div>
                            )}
                          </dd>
                        </div>
                        <div className="space-y-2 pt-1.5">
                          <button
                            type="button"
                            disabled={Boolean(cloudTest?.running)}
                            onClick={() => void handleRunCloudTest()}
                            className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[#0F766E] bg-white px-4 py-2 text-xs font-semibold text-[#0F766E] transition-colors hover:bg-teal-50 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
                          >
                            {cloudTest?.running ? 'Testing Cloud…' : 'Test Cloud'}
                          </button>
                          {cloudTest && (
                            <div
                              role="status"
                              className="space-y-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 font-mono text-[11px] text-slate-800"
                            >
                              <div>
                                <span className="font-semibold">a) App Check token: </span>
                                {cloudTest.appCheck === null ? (
                                  <span>checking…</span>
                                ) : cloudTest.appCheck.ok ? (
                                  <span className="font-semibold text-teal-800">yes</span>
                                ) : (
                                  <span className="break-words text-red-700">
                                    no{cloudTest.appCheck.error ? ` — ${cloudTest.appCheck.error}` : ''}
                                  </span>
                                )}
                              </div>
                              <div className="space-y-1">
                                <div className="font-semibold">b) Cloud model chain (plain call):</div>
                                {cloudTest.attempts.length === 0 && cloudTest.running && (
                                  <div className="pl-2 text-slate-500">running plain call…</div>
                                )}
                                {cloudTest.attempts.map((item) => (
                                  <div key={item.overallAttempt} className="break-words pl-2">
                                    {item.model} · try {item.attempt} · {item.ms !== null ? `${item.ms}ms` : '…'} ·{' '}
                                    {item.status === 'running' ? (
                                      <span className="text-slate-600">running…</span>
                                    ) : item.status === 'pass' ? (
                                      <span className="font-semibold text-teal-800">
                                        PASS{item.detail ? ` (${item.detail})` : ''}
                                      </span>
                                    ) : (
                                      <span className="text-red-700">
                                        FAIL{item.detail ? ` — ${item.detail}` : ''}
                                      </span>
                                    )}
                                  </div>
                                ))}
                                {cloudTest.finalOutcome && (
                                  <div className="space-y-0.5 pt-1 font-semibold">
                                    <div>
                                      Final:{' '}
                                      {cloudTest.finalOutcome.ok ? (
                                        <span className="text-teal-800">
                                          PASS ({cloudTest.finalOutcome.model})
                                        </span>
                                      ) : (
                                        <span className="break-words text-red-700">
                                          FAIL
                                          {cloudTest.finalOutcome.rawError
                                            ? ` — ${cloudTest.finalOutcome.rawError}`
                                            : ''}
                                        </span>
                                      )}
                                    </div>
                                    <div>
                                      grounded ={' '}
                                      <span
                                        className={
                                          cloudTest.finalOutcome.grounded ? 'text-teal-800' : 'text-amber-800'
                                        }
                                      >
                                        {cloudTest.finalOutcome.grounded ? 'yes' : 'no'}
                                      </span>
                                    </div>
                                  </div>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      </dl>
                    )}
                  </div>

                  {/* #test panel + Repo rules */}
                  <div className="space-y-2.5 rounded-xl border border-slate-200 bg-white p-3">
                    <div className="flex items-center justify-between">
                      <p className="font-semibold text-slate-900">Disruption &amp; engine tests</p>
                      <span className="font-mono text-xs text-slate-500">#test</span>
                    </div>

                    <button
                      id="test"
                      type="button"
                      disabled={!hasPlan}
                      onClick={() => {
                        onTestCancelledTrain();
                        onClose();
                      }}
                      className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-900 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
                    >
                      <FlaskConical className="h-4 w-4 text-[#0F766E]" aria-hidden="true" />
                      <span>Test: cancelled train</span>
                    </button>

                    <button
                      type="button"
                      disabled={offlineTestRunning}
                      onClick={() => void handleRunFirebaseOfflineTest()}
                      className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-900 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
                    >
                      <span>
                        {offlineTestRunning
                          ? 'Running on-device test…'
                          : 'Test: Firebase AI on-device (0 network check)'}
                      </span>
                    </button>

                    {offlineTestReport && (
                      <p
                        role="status"
                        className="rounded-lg border border-teal-200 bg-teal-50 px-3 py-2 text-xs font-medium text-teal-950"
                      >
                        {offlineTestReport}
                      </p>
                    )}

                    <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                      <p className="font-semibold text-slate-800">Repo rules</p>
                      <p className="mt-0.5 leading-relaxed">
                        Verify with search that all inference uses <code className="font-mono">firebase/ai</code> and <code className="font-mono">getAI</code> inside <code className="font-mono">src/engine/firebaseEngine.ts</code>, with zero direct model endpoints, zero browser AI globals, and zero API keys in the repo.
                      </p>
                    </div>

                    {!hasPlan && (
                      <p className="text-xs text-slate-500">
                        Set up a trip or open the example first to run interactive tests.
                      </p>
                    )}
                  </div>

                  {/* Limits section */}
                  <div className="rounded-xl border border-slate-200 bg-white p-3">
                    <button
                      type="button"
                      onClick={() => setShowLimits((v) => !v)}
                      aria-expanded={showLimits}
                      className="flex min-h-[36px] w-full items-center justify-between text-left font-semibold text-slate-900"
                    >
                      <span className="inline-flex items-center gap-2">
                        <Info className="h-4 w-4 text-[#0F766E]" aria-hidden="true" />
                        <span>Limits</span>
                      </span>
                      <span className="text-xs font-medium text-[#0F766E]">
                        {showLimits ? 'Hide' : 'Show'}
                      </span>
                    </button>
                    {showLimits && (
                      <ul className="mt-2.5 space-y-1.5 border-t border-slate-200 pt-2.5 text-xs text-slate-600">
                        <li>
                          <strong>{getEngineBadgeText('nano')}</strong>: runs offline on supported desktop Chrome.
                        </li>
                        <li>
                          <strong>{getEngineBadgeText('cloud')}</strong>: handles initial setup, grounded fares, and phone/desktop online answers when Nano is unavailable.
                        </li>
                        <li>
                          <strong>{getEngineBadgeText('template')}</strong>: always available offline with your saved trip plan and deterministic numbers.
                        </li>
                      </ul>
                    )}
                  </div>
                </div>
              )}
            </div>
        </div>
      </div>

      {confirmDeleteOpen && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="settings-delete-trip-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setConfirmDeleteOpen(false);
          }}
        >
          <div className="w-full max-w-[360px] space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xl">
            <h3 id="settings-delete-trip-title" className="text-base font-bold text-slate-900">
              Delete this trip?
            </h3>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteOpen(false)}
                className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmDeleteOpen(false);
                  onClearPlan();
                  onClose();
                }}
                className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-red-600"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
