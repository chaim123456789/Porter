import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type {
  EngineId,
  NanoStatus,
  RouteOption,
  SupportedLanguage,
  TripBundle,
  TripPlan,
} from './types';
import type { FirebaseDebugInfo } from './firebase';
import {
  clearBundle,
  clearPlan,
  loadBundle,
  loadPickedRouteId,
  loadPlan,
  replacePlan,
  saveBundle,
  savePickedRouteId,
  savePlan,
} from './store';
import { validateTripPlan } from './engine/validate';
import {
  buildRoutesForPlan,
  buildSampleHeathrowPlan,
  getPrebuiltHeathrowBundle,
  matchVerifiedRoute,
} from './data/verifiedRoutes';
import {
  buildSampleZurichPlan,
  getPrebuiltZurichBundle,
} from './data/exampleZurich';
import {
  buildSampleLondonPlan,
  getPrebuiltLondonBundle,
} from './data/exampleLondon';
import { isLikelyTouchPhone } from './lib/device';
import {
  getLastAiCall,
  recordLastAiCall,
  sanitizeAiError,
  type LastAiCallSource,
} from './lib/lastAiCall';
import { useOnlineStatus } from './lib/pwa';
import { Header } from './components/Header';
import { SettingsModal } from './components/SettingsModal';
import { SetupScreen, type ExtractionDraft } from './components/SetupScreen';
import { ConfirmCard } from './components/ConfirmCard';

const BG_NANO_MODEL = 'gemini-nano (on-device)';

function recordBackgroundAiError(
  source: LastAiCallSource,
  model: string,
  err: unknown
): void {
  const existing = getLastAiCall();
  if (existing && !existing.ok && Date.now() - Date.parse(existing.time) < 5000) {
    return;
  }
  recordLastAiCall({
    source,
    model,
    ok: false,
    rawError: err,
  });
}

const TripWorkspace = lazy(() =>
  import('./components/TripWorkspace').then((mod) => ({
    default: mod.TripWorkspace,
  }))
);

const QUIET_HOURS_KEY = 'porter_quiet_hours_v1';

export default function App() {
  const isOnline = useOnlineStatus();
  const [plan, setPlan] = useState<TripPlan | null>(null);
  const [bundle, setBundle] = useState<TripBundle | null>(null);
  const [bundleLoadingStatus, setBundleLoadingStatus] = useState<string | null>(null);
  const [pickedRouteId, setPickedRouteId] = useState<string | null>(null);
  const [isLoaded, setIsLoaded] = useState(false);
  const [draft, setDraft] = useState<ExtractionDraft | null>(null);
  const [setupFlightInput, setSetupFlightInput] = useState('');
  const [setupHotelInput, setSetupHotelInput] = useState('');
  const [setupSpokenTranscript, setSetupSpokenTranscript] = useState('');
  const [showHomeSetup, setShowHomeSetup] = useState(false);
  const [autoStartVoice, setAutoStartVoice] = useState(false);

  const [language, setLanguage] = useState<SupportedLanguage>('English');
  const [quietHours, setQuietHours] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(QUIET_HOURS_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const [trainCancelled, setTrainCancelled] = useState(false);
  const [testTriggerCounter, setTestTriggerCounter] = useState(0);

  const [firebaseConfigured, setFirebaseConfigured] = useState<boolean | null>(null);
  const [firebaseDebugInfo, setFirebaseDebugInfo] = useState<FirebaseDebugInfo | null>(null);
  const [lastFirebaseErr, setLastFirebaseErr] = useState<string | null>(null);
  const [nanoStatus, setNanoStatus] = useState<NanoStatus>('not ready');
  const [isSettingUpNano, setIsSettingUpNano] = useState(false);
  const [nanoProgress, setNanoProgress] = useState<number | null>(null);
  const [nanoError, setNanoError] = useState<string | null>(null);
  const [isTouchPhone, setIsTouchPhone] = useState(false);

  // Engine badge starts hidden (null); set only when an engine produces a user-visible answer.
  const [activeEngine, setActiveEngine] = useState<EngineId | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [openDebugPanel, setOpenDebugPanel] = useState(false);

  const bundleInFlightRef = useRef(false);
  const nanoPollTimerRef = useRef<number | null>(null);

  const stopNanoPoll = useCallback(() => {
    if (nanoPollTimerRef.current !== null) {
      window.clearInterval(nanoPollTimerRef.current);
      nanoPollTimerRef.current = null;
    }
  }, []);

  const syncFirebaseMeta = useCallback(async () => {
    try {
      const fb = await import('./firebase');
      const state = await fb.initFirebase();
      setFirebaseConfigured(state.isFirebaseConfigured);
      setFirebaseDebugInfo(state.debugInfo);
      setLastFirebaseErr(fb.getLastFirebaseError());
      return state;
    } catch (err) {
      const sanitized = sanitizeAiError(err);
      console.error('Firebase sync failed:', err);
      setFirebaseConfigured(false);
      setLastFirebaseErr(sanitized);
      recordBackgroundAiError('Cloud', 'firebase-init', err);
      return null;
    }
  }, []);

  const refreshNanoAvailability = useCallback(async () => {
    const touchPhone = isLikelyTouchPhone();
    setIsTouchPhone(touchPhone);

    const state = await syncFirebaseMeta();
    if (touchPhone || !state || !state.isFirebaseConfigured) {
      setNanoStatus('not ready');
      return;
    }

    try {
      setNanoStatus((prev) => (prev === 'ready' ? 'ready' : 'checking'));
      const { probeNanoAvailability } = await import('./engine/firebaseEngine');
      const status = await probeNanoAvailability({ silent: true });
      setNanoStatus(status);
      if (status === 'ready') {
        setIsSettingUpNano(false);
        stopNanoPoll();
      }
    } catch (err) {
      console.error('Nano availability probe failed:', err);
      setNanoStatus('not ready');
    }
  }, [stopNanoPoll, syncFirebaseMeta]);

  const buildAndPersistBundle = useCallback(
    async (targetPlan: TripPlan): Promise<{ plan: TripPlan; bundle: TripBundle | null }> => {
      if (bundleInFlightRef.current) {
        return { plan: targetPlan, bundle: null };
      }

      bundleInFlightRef.current = true;
      setBundleLoadingStatus('Gathering your trip info...');

      try {
        await syncFirebaseMeta();
        const { generateTripBundleWithFirebase } = await import('./engine/firebaseEngine');
        const res = await generateTripBundleWithFirebase(targetPlan, {
          onStatusChange: (msg) => {
            setBundleLoadingStatus(msg);
          },
        });

        let updatedPlan: TripPlan = {
          ...targetPlan,
          lastUpdated: res.bundle.lastUpdated,
          airport: {
            ...targetPlan.airport,
            iata: targetPlan.airport.iata || res.resolvedMeta?.airportIata || null,
            name: targetPlan.airport.name || res.resolvedMeta?.airportName || null,
            country: targetPlan.airport.country || res.resolvedMeta?.airportCountry || null,
          },
          hotel: {
            ...targetPlan.hotel,
            address: targetPlan.hotel.address || res.resolvedMeta?.hotelAddress || null,
          },
          flight: {
            ...targetPlan.flight,
            number: targetPlan.flight.number || res.resolvedMeta?.flightNumber || null,
            landingLocalISO:
              targetPlan.flight.landingLocalISO || res.resolvedMeta?.landingLocalISO || null,
          },
          options: res.bundle.options.length > 0 ? res.bundle.options : targetPlan.options,
        };
        updatedPlan = {
          ...updatedPlan,
          verifiedRoute: Boolean(matchVerifiedRoute(updatedPlan)),
        };

        const savedBundle = await saveBundle(res.bundle);
        const savedPlan = await replacePlan(() => updatedPlan);
        setBundle(savedBundle);
        setPlan(savedPlan);
        setActiveEngine('bundle');
        return { plan: savedPlan, bundle: savedBundle };
      } catch (err) {
        console.error('Trip bundle generation failed:', err);
        recordBackgroundAiError('Cloud', 'gemini-3.5-flash-lite', err);
        return { plan: targetPlan, bundle: null };
      } finally {
        bundleInFlightRef.current = false;
        setBundleLoadingStatus(null);
      }
    },
    [syncFirebaseMeta]
  );

  // Check Firebase configuration once when the app first loads
  useEffect(() => {
    void syncFirebaseMeta();
  }, [syncFirebaseMeta]);

  // Open #debug panel automatically when #debug hash is navigated to
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleHash = () => {
      if (window.location.hash.toLowerCase() === '#debug') {
        setOpenDebugPanel(true);
        setSettingsOpen(true);
        void syncFirebaseMeta();
      }
    };
    handleHash();
    window.addEventListener('hashchange', handleHash);
    return () => window.removeEventListener('hashchange', handleHash);
  }, [syncFirebaseMeta]);

  // Load saved trip & offline Trip Bundle on startup (0 Cloud calls!)
  useEffect(() => {
    let active = true;
    loadPlan().then(async (saved) => {
      if (!active) return;
      if (saved) {
        let readyPlan = saved;
        if (!saved.options || saved.options.length === 0) {
          const built = buildRoutesForPlan(saved);
          if (validateTripPlan(built).valid) {
            readyPlan = await savePlan(built);
          }
        }
        const savedBundle = await loadBundle(readyPlan.id);
        if (!active) return;
        setPlan(readyPlan);
        setBundle(savedBundle);
        setActiveEngine(savedBundle ? 'bundle' : null);
        setPickedRouteId(loadPickedRouteId(readyPlan.id));
      }
      setIsLoaded(true);
    });
    return () => {
      active = false;
    };
  }, []);

  // Only probe desktop Nano when a trip plan exists
  useEffect(() => {
    if (!plan) {
      setIsTouchPhone(isLikelyTouchPhone());
      return;
    }
    void refreshNanoAvailability();
    const handleFocus = () => {
      void refreshNanoAvailability();
    };
    window.addEventListener('focus', handleFocus);
    return () => {
      window.removeEventListener('focus', handleFocus);
      stopNanoPoll();
    };
  }, [plan, refreshNanoAvailability, stopNanoPoll]);

  // Silently warm up and cache Nano chat session once when a trip is open and Nano is ready
  useEffect(() => {
    if (!plan || isTouchPhone || nanoStatus !== 'ready') return;
    void import('./engine/firebaseEngine').then(({ warmUpNanoChatSession }) =>
      warmUpNanoChatSession()
    );
  }, [plan, isTouchPhone, nanoStatus]);

  const handleStartNanoSetup = async () => {
    if (isLikelyTouchPhone()) return;
    setNanoError(null);
    setNanoProgress(null);
    setIsSettingUpNano(true);
    stopNanoPoll();

    nanoPollTimerRef.current = window.setInterval(() => {
      void import('./engine/firebaseEngine')
        .then(({ probeNanoAvailability }) => probeNanoAvailability())
        .then((status) => {
          if (status === 'ready') {
            setNanoStatus('ready');
            setIsSettingUpNano(false);
            stopNanoPoll();
          }
        })
        .catch((err) => {
          console.error('Nano setup poll failed:', err);
          recordBackgroundAiError('Nano', BG_NANO_MODEL, err);
        });
    }, 5000);

    try {
      const { initializeNanoOnDevice } = await import('./engine/firebaseEngine');
      const status = await initializeNanoOnDevice((loaded) => {
        setNanoProgress(loaded);
      });
      if (status === 'ready') {
        setNanoStatus('ready');
        setIsSettingUpNano(false);
        stopNanoPoll();
      }
    } catch (err) {
      stopNanoPoll();
      setIsSettingUpNano(false);
      setNanoProgress(null);
      setNanoError(err instanceof Error ? err.message : String(err));
      await refreshNanoAvailability();
    }
  };

  // 1 Cloud call on trip creation
  const handleConfirmPlan = async (confirmedPlan: TripPlan) => {
    setTrainCancelled(false);
    const built = buildRoutesForPlan(confirmedPlan);
    const saved = await savePlan(built);
    setPlan(saved);
    setBundle(null);
    setPickedRouteId(null);
    setShowHomeSetup(false);
    if (draft?.previewImageUrl) {
      URL.revokeObjectURL(draft.previewImageUrl);
    }
    draft?.previewImageUrls?.forEach((url) => URL.revokeObjectURL(url));
    setDraft(null);
    setSetupFlightInput('');
    setSetupHotelInput('');
    setSetupSpokenTranscript('');
    setActiveEngine(null);

    await buildAndPersistBundle(saved);
  };

  // Pre-built examples (Heathrow / Zurich / London) load immediately with 0 Cloud calls
  const handleLoadExample = async (
    exampleId: 'heathrow' | 'zurich' | 'london' = 'heathrow'
  ) => {
    setTrainCancelled(false);
    const sample =
      exampleId === 'zurich'
        ? buildSampleZurichPlan()
        : exampleId === 'london'
          ? buildSampleLondonPlan()
          : buildSampleHeathrowPlan();
    const sampleBundle =
      exampleId === 'zurich'
        ? getPrebuiltZurichBundle(sample)
        : exampleId === 'london'
          ? getPrebuiltLondonBundle(sample)
          : getPrebuiltHeathrowBundle(sample, 'westminster');

    const saved = await savePlan(sample);
    const savedBundle = await saveBundle(sampleBundle);
    setPlan(saved);
    setBundle(savedBundle);
    setPickedRouteId(null);
    setShowHomeSetup(false);
    if (draft?.previewImageUrl) {
      URL.revokeObjectURL(draft.previewImageUrl);
    }
    draft?.previewImageUrls?.forEach((url) => URL.revokeObjectURL(url));
    setDraft(null);
    setSetupFlightInput('');
    setSetupHotelInput('');
    setSetupSpokenTranscript('');
    setActiveEngine('bundle');
  };

  const handlePickRoute = (option: RouteOption) => {
    if (!plan) return;
    setPickedRouteId(option.id);
    savePickedRouteId(plan.id, option.id);
  };

  // Rebuild exception (a): user edits flight, hotel, or arrival time
  const handleUpdateTripDetails = async (updates: {
    flightNumber: string | null;
    hotelName: string | null;
    hotelAddress: string | null;
    landingLocalISO: string | null;
  }): Promise<TripPlan> => {
    if (!plan) {
      throw new Error('No active trip plan.');
    }

    let expiresAt = plan.expiresAt;
    if (updates.landingLocalISO) {
      const landingMs = Date.parse(updates.landingLocalISO);
      if (!Number.isNaN(landingMs)) {
        expiresAt = new Date(landingMs + 24 * 60 * 60 * 1000).toISOString();
      }
    }

    const updatedCandidate: TripPlan = {
      ...plan,
      lastUpdated: new Date().toISOString(),
      expiresAt,
      flight: {
        ...plan.flight,
        number: updates.flightNumber ?? plan.flight.number,
        landingLocalISO: updates.landingLocalISO,
      },
      hotel: {
        ...plan.hotel,
        name: updates.hotelName ?? plan.hotel.name,
        address: updates.hotelAddress,
      },
    };
    const rebuiltBase = buildRoutesForPlan({
      ...updatedCandidate,
      verifiedRoute: Boolean(matchVerifiedRoute(updatedCandidate)),
    });
    const savedBase = await replacePlan(() => rebuiltBase);
    setPlan(savedBase);

    const bundleOutcome = await buildAndPersistBundle(savedBase);
    return bundleOutcome.plan;
  };

  // Rebuild exception (b): user taps "Re-download Trip Info"
  const handleRedownloadBundle = async () => {
    if (!plan) return;
    await buildAndPersistBundle(plan);
  };

  const handleToggleQuietHours = () => {
    setQuietHours((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(QUIET_HOURS_KEY, String(next));
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  };

  const handleTestCancelledTrain = () => {
    if (!plan) return;
    setTrainCancelled(true);
    const pickedOpt = pickedRouteId
      ? plan.options.find((o) => o.id === pickedRouteId)
      : null;
    if (pickedOpt && pickedOpt.mode === 'public') {
      setPickedRouteId(null);
      savePickedRouteId(plan.id, null);
    }
    setTestTriggerCounter((c) => c + 1);
  };

  const handleClearPlan = async () => {
    const tripIdToClear = plan?.id ?? bundle?.tripId;
    if (plan) {
      savePickedRouteId(plan.id, null);
    }
    await clearPlan(tripIdToClear);
    await clearBundle();

    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      try {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister()));
      } catch {
        // Ignore service worker cleanup errors
      }
    }

    setPlan(null);
    setBundle(null);
    setBundleLoadingStatus(null);
    setPickedRouteId(null);
    setShowHomeSetup(false);
    if (draft?.previewImageUrl) {
      URL.revokeObjectURL(draft.previewImageUrl);
    }
    draft?.previewImageUrls?.forEach((url) => URL.revokeObjectURL(url));
    setDraft(null);
    setSetupFlightInput('');
    setSetupHotelInput('');
    setSetupSpokenTranscript('');
    setTrainCancelled(false);
    setActiveEngine(null);
  };

  // No extra Cloud calls during typed Setup -> Confirm (1 Cloud call happens once on Confirm)
  const handleSetupExtracted = (nextDraft: ExtractionDraft) => {
    if (draft?.previewImageUrl && draft.previewImageUrl !== nextDraft.previewImageUrl) {
      URL.revokeObjectURL(draft.previewImageUrl);
    }
    draft?.previewImageUrls?.forEach((url) => {
      if (!nextDraft.previewImageUrls?.includes(url)) {
        URL.revokeObjectURL(url);
      }
    });
    setDraft(nextDraft);
    setActiveEngine(nextDraft.source === 'upload' && !nextDraft.errorReason ? 'cloud' : null);
  };

  return (
    <div className="flex min-h-screen flex-col bg-slate-50 text-slate-900">
      <Header
        isOnline={isOnline}
        isFirebaseConfigured={firebaseConfigured}
        lastUpdated={bundle?.lastUpdated ?? plan?.lastUpdated ?? null}
        activeEngine={activeEngine}
        nanoStatus={nanoStatus}
        isSettingUpNano={isSettingUpNano}
        nanoProgress={nanoProgress}
        nanoError={nanoError}
        isTouchPhone={isTouchPhone}
        quietHours={quietHours}
        onStartNanoSetup={() => void handleStartNanoSetup()}
        onOpenSettings={() => {
          setOpenDebugPanel(false);
          void syncFirebaseMeta();
          setSettingsOpen(true);
        }}
      />

      <div className="flex-1">
        {!isLoaded ? (
          <div className="mx-auto max-w-[480px] px-4 py-12 text-center text-sm text-slate-500">
            Loading Porter…
          </div>
        ) : draft ? (
          <ConfirmCard
            draft={draft}
            isOnline={isOnline}
            onConfirm={(confirmed) => void handleConfirmPlan(confirmed)}
            onRetryVoice={() => {
              if (draft.previewImageUrl) {
                URL.revokeObjectURL(draft.previewImageUrl);
              }
              draft.previewImageUrls?.forEach((url) => URL.revokeObjectURL(url));
              setDraft(null);
              setActiveEngine(null);
              setAutoStartVoice(true);
            }}
            onCancel={() => {
              if (draft.previewImageUrl) {
                URL.revokeObjectURL(draft.previewImageUrl);
              }
              draft.previewImageUrls?.forEach((url) => URL.revokeObjectURL(url));
              setDraft(null);
              setActiveEngine(bundle ? 'bundle' : null);
            }}
          />
        ) : plan && !showHomeSetup ? (
          <Suspense
            fallback={
              <div className="mx-auto max-w-[480px] px-4 py-12 text-center text-sm text-slate-500">
                Loading Porter…
              </div>
            }
          >
            <TripWorkspace
              plan={plan}
              bundle={bundle}
              bundleLoadingStatus={bundleLoadingStatus}
              isOnline={isOnline}
              nanoStatus={nanoStatus}
              pickedRouteId={pickedRouteId}
              language={language}
              quietHours={quietHours}
              trainCancelled={trainCancelled}
              testTriggerCounter={testTriggerCounter}
              onBackToHome={() => setShowHomeSetup(true)}
              onDeleteTrip={() => void handleClearPlan()}
              onRestoreTrain={() => setTrainCancelled(false)}
              onUpdateTripDetails={handleUpdateTripDetails}
              onPickRoute={handlePickRoute}
              onRedownloadBundle={() => void handleRedownloadBundle()}
              onEngineChange={(engine) => {
                setActiveEngine(engine);
              }}
            />
          </Suspense>
        ) : (
          <SetupScreen
            isOnline={isOnline}
            autoStartVoice={autoStartVoice}
            hasSavedTrip={Boolean(plan)}
            flightInputValue={setupFlightInput}
            onFlightInputChange={setSetupFlightInput}
            hotelInputValue={setupHotelInput}
            onHotelInputChange={setSetupHotelInput}
            spokenTranscriptValue={setupSpokenTranscript}
            onSpokenTranscriptChange={setSetupSpokenTranscript}
            onAutoVoiceHandled={() => setAutoStartVoice(false)}
            onExtracted={handleSetupExtracted}
            onLoadExample={(exampleId) => void handleLoadExample(exampleId)}
            onCancelTrip={() => {
              if (plan) {
                setShowHomeSetup(false);
              }
            }}
          />
        )}
      </div>

      <SettingsModal
        open={settingsOpen}
        onClose={() => {
          setSettingsOpen(false);
          setOpenDebugPanel(false);
        }}
        nanoStatus={nanoStatus}
        isTouchPhone={isTouchPhone}
        isFirebaseConfigured={Boolean(firebaseConfigured)}
        debugInfo={firebaseDebugInfo}
        defaultOpenDebug={openDebugPanel}
        activeEngine={activeEngine}
        lastFirebaseError={lastFirebaseErr}
        plan={plan}
        bundle={bundle}
        isOnline={isOnline}
        bundleLoadingStatus={bundleLoadingStatus}
        onRedownloadBundle={() => void handleRedownloadBundle()}
        language={language}
        onChangeLanguage={setLanguage}
        quietHours={quietHours}
        onToggleQuietHours={handleToggleQuietHours}
        onTestCancelledTrain={handleTestCancelledTrain}
        onClearPlan={() => void handleClearPlan()}
      />
    </div>
  );
}
