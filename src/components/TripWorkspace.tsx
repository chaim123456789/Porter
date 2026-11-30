import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, CreditCard, Edit3, Mic, Send, Square, Trash2 } from 'lucide-react';
import type { EngineId, NanoStatus, RouteOption, TripBundle, TripPlan } from '../types';
import { formatUpdatedAge } from '../lib/pwa';
import { startVoiceCapture, type VoiceController } from '../lib/voice';
import { translateAnswerAndTitles, type SupportedLanguage } from '../lib/translate';
import { runRoutedQuestion } from '../engine/router';
import { formatDuration, formatPrice } from '../engine/validate';
import { ComparePanel } from './ComparePanel';
import { DriverCard } from './DriverCard';
import { EngineBadge } from './EngineBadge';

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  engine?: EngineId;
  matchedRouteId?: string | null;
  nanoCheckedNote?: string | null;
  cloudFallbackNote?: string | null;
  answeredOffline?: boolean;
}

interface TripWorkspaceProps {
  plan: TripPlan;
  bundle: TripBundle | null;
  bundleLoadingStatus: string | null;
  isOnline: boolean;
  nanoStatus: NanoStatus;
  pickedRouteId: string | null;
  language: SupportedLanguage;
  quietHours: boolean;
  trainCancelled: boolean;
  testTriggerCounter: number;
  onBackToHome: () => void;
  onDeleteTrip: () => void;
  onRestoreTrain: () => void;
  onUpdateTripDetails: (updates: {
    flightNumber: string | null;
    hotelName: string | null;
    hotelAddress: string | null;
    landingLocalISO: string | null;
  }) => Promise<TripPlan>;
  onPickRoute: (option: RouteOption) => void;
  onRedownloadBundle: () => void;
  onEngineChange: (engine: EngineId | null) => void;
}

const QUICK_QUESTIONS: Array<{ label: string; question: string; event?: string }> = [
  {
    label: 'Compare Cabs vs Public Transport',
    question: 'Compare Cabs vs Public Transport with time and money breakdown for my trip.',
  },
  {
    label: 'Compare Cabs vs Rental',
    question: 'Compare Cabs vs Rental with time and money breakdown for my trip.',
  },
  {
    label: 'I missed my stop',
    question: 'I missed my stop on the way to my hotel. How do I get back safely?',
    event: 'missed_stop',
  },
  {
    label: "It's 2am, what's safe?",
    question: "It's 2am, what's safe to get to my hotel?",
    event: 'late_night_2am',
  },
  {
    label: 'Fake taxi check',
    question: 'How do I spot fake taxis or touts at the airport?',
  },
  {
    label: 'Oyster & contactless',
    question: 'How do Oyster and contactless payments work on public transport?',
  },
  {
    label: 'Phone dies',
    question: 'What should I do if my phone dies before I reach my hotel?',
  },
];

function formatLandingInput(iso: string | null): string {
  if (!iso) return '';
  const m = iso.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})/);
  return m ? m[1] : iso;
}

function normalizePromptText(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, ' ');
}

function isCoveredBySuggestionButton(question: string): boolean {
  const normalized = normalizePromptText(question);
  return QUICK_QUESTIONS.some(
    (chip) =>
      normalizePromptText(chip.label) === normalized ||
      normalizePromptText(chip.question) === normalized
  );
}

export const TripWorkspace: React.FC<TripWorkspaceProps> = ({
  plan,
  bundle,
  bundleLoadingStatus,
  isOnline,
  nanoStatus,
  pickedRouteId,
  language,
  quietHours,
  trainCancelled,
  testTriggerCounter,
  onBackToHome,
  onDeleteTrip,
  onRestoreTrain,
  onUpdateTripDetails,
  onPickRoute,
  onRedownloadBundle,
  onEngineChange,
}) => {
  const airportNameTrimmed = plan.airport.name?.trim() || '';
  const airportIataTrimmed = plan.airport.iata?.trim() || '';
  const airportLabel = airportNameTrimmed
    ? airportIataTrimmed && !airportNameTrimmed.includes(`(${airportIataTrimmed})`)
      ? `${airportNameTrimmed} (${airportIataTrimmed})`
      : airportNameTrimmed
    : airportIataTrimmed || 'Airport';
  const hotelLabel = plan.hotel.name ?? plan.hotel.address ?? 'Hotel not set';
  const flightLabel = plan.flight.number ?? airportLabel;
  const routeSummaryLabel = plan.flight.number
    ? `${plan.flight.number} to ${hotelLabel}`
    : `${airportLabel} to ${hotelLabel}`;
  const updatedLabel = formatUpdatedAge(bundle?.lastUpdated ?? plan.lastUpdated) ?? 'Updated 0m ago';

  const [questionInput, setQuestionInput] = useState('');
  const [phase, setPhase] = useState<'idle' | 'thinking' | 'streaming' | 'done'>('idle');
  const [messages, setMessages] = useState<ChatMessage[]>(() => [
    {
      id: 'welcome',
      role: 'assistant',
      text: `Ready for ${routeSummaryLabel}. Ask about Cabs vs Public Transport, Cabs vs Rental, 2am safety, missed stops, or tap Compare below — all saved offline.`,
      engine: 'template',
    },
  ]);

  const [showEditTripForm, setShowEditTripForm] = useState(false);
  const [showDriverCard, setShowDriverCard] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [editFlight, setEditFlight] = useState(plan.flight.number ?? '');
  const [editHotel, setEditHotel] = useState(plan.hotel.name ?? plan.hotel.address ?? '');
  const [editLanding, setEditLanding] = useState(formatLandingInput(plan.flight.landingLocalISO));
  const [isSavingTripEdit, setIsSavingTripEdit] = useState(false);

  const [translatedTitles, setTranslatedTitles] = useState<Record<string, string>>({});
  const [translationUnavailable, setTranslationUnavailable] = useState(false);

  const [isRecording, setIsRecording] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const voiceRef = useRef<VoiceController | null>(null);
  const lastTestCounterRef = useRef(0);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setEditFlight(plan.flight.number ?? '');
    setEditHotel(plan.hotel.name ?? plan.hotel.address ?? '');
    setEditLanding(formatLandingInput(plan.flight.landingLocalISO));
  }, [plan.id, plan.flight.number, plan.hotel.name, plan.hotel.address, plan.flight.landingLocalISO]);

  useEffect(() => {
    return () => {
      voiceRef.current?.stop();
    };
  }, []);

  useEffect(() => {
    const el = chatScrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, phase]);

  const ask = async (
    rawQuestion: string,
    engineOverride?: EngineId,
    explicitPickedId?: string | null,
    overridePlan?: TripPlan,
    overrideTrainCancelled?: boolean,
    eventName?: string,
    useHybridAi = false,
    selectedOptionId?: string | null
  ): Promise<{
    answer: string;
    engine: EngineId;
    nanoCheckedNote?: string | null;
    cloudFallbackNote?: string | null;
    answeredOffline?: boolean;
  } | null> => {
    const clean = rawQuestion.trim();
    const activePlan = overridePlan ?? plan;
    const isTrainCancelled =
      overrideTrainCancelled !== undefined ? overrideTrainCancelled : trainCancelled;

    if (!clean) return null;

    const answeredOffline = !isOnline;
    const effectivePickedId =
      explicitPickedId !== undefined ? explicitPickedId : pickedRouteId;
    const shouldUseHybridAi = Boolean(useHybridAi && !isCoveredBySuggestionButton(clean));

    const userMsgId = `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const assistantMsgId = `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    setVoiceError(null);
    setQuestionInput('');
    setTranslationUnavailable(false);
    setPhase('thinking');
    setMessages((prev) => [
      ...prev,
      { id: userMsgId, role: 'user', text: clean },
      { id: assistantMsgId, role: 'assistant', text: 'Checking your saved trip info…' },
    ]);

    const result = await runRoutedQuestion(clean, activePlan, {
      engineOverride,
      pickedRouteId: effectivePickedId,
      trainCancelled: isTrainCancelled,
      event: eventName,
      bundle,
      useHybridAi: shouldUseHybridAi,
      selectedOptionId,
      nanoStatus,
      isOnline,
      callbacks: {
        onPhaseChange: (nextPhase) => {
          setPhase(nextPhase);
        },
        onEngineResolved: (engine) => {
          onEngineChange(engine);
        },
        onChunk: (partial) => {
          setMessages((prev) =>
            prev.map((m) => (m.id === assistantMsgId ? { ...m, text: partial } : m))
          );
        },
      },
    });

    setMessages((prev) =>
      prev.map((m) =>
        m.id === assistantMsgId
          ? {
              ...m,
              text: result.answer,
              engine: result.engine,
              matchedRouteId: result.routeId,
              nanoCheckedNote: result.nanoCheckedNote ?? null,
              cloudFallbackNote: result.cloudFallbackNote ?? null,
              answeredOffline,
            }
          : m
      )
    );
    onEngineChange(result.engine);
    setPhase('done');
    return {
      answer: result.answer,
      engine: result.engine,
      nanoCheckedNote: result.nanoCheckedNote ?? null,
      cloudFallbackNote: result.cloudFallbackNote ?? null,
      answeredOffline,
    };
  };

  // Trigger re-plan immediately when "Test: cancelled train" (#test) is tapped
  useEffect(() => {
    if (testTriggerCounter > lastTestCounterRef.current) {
      lastTestCounterRef.current = testTriggerCounter;
      void ask(
        'The train is cancelled. Re-plan my trip using only the remaining options.',
        undefined,
        null,
        plan,
        true,
        'train_cancelled'
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [testTriggerCounter]);

  // Translate Compare titles only when language !== English
  useEffect(() => {
    let active = true;
    if (language === 'English') {
      setTranslatedTitles({});
      setTranslationUnavailable(false);
      return;
    }

    translateAnswerAndTitles({
      targetLanguage: language,
      plan,
      answerText: null,
      isOnline,
    }).then((res) => {
      if (!active) return;
      setTranslatedTitles(res.translatedTitles);
      setTranslationUnavailable(res.unavailable);
    });

    return () => {
      active = false;
    };
  }, [language, plan, isOnline]);

  const handlePickOption = (option: RouteOption) => {
    onPickRoute(option);
    void ask(
      `What is your recommendation for getting to my hotel now that I picked ${option.title}?`,
      undefined,
      option.id
    );
  };

  const handleEditTripSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanHotel = editHotel.trim();
    const cleanFlight = editFlight.trim();
    const cleanLanding = editLanding.trim();
    if (!cleanHotel && !cleanFlight) return;

    setIsSavingTripEdit(true);
    try {
      const updated = await onUpdateTripDetails({
        flightNumber: cleanFlight || null,
        hotelName: cleanHotel || null,
        hotelAddress: null,
        landingLocalISO: cleanLanding || null,
      });
      setShowEditTripForm(false);
      await ask(
        `My trip changed (${updated.flight.number ?? 'flight'} to ${updated.hotel.name ?? 'hotel'}). Re-plan my route.`,
        undefined,
        pickedRouteId,
        updated,
        undefined,
        'hotel_changed'
      );
    } finally {
      setIsSavingTripEdit(false);
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void ask(questionInput, undefined, undefined, undefined, undefined, undefined, true);
  };

  const handleMicToggle = () => {
    if (!isOnline) {
      setVoiceError('Needs a connection');
      return;
    }

    if (isRecording) {
      voiceRef.current?.stop();
      setIsRecording(false);
      return;
    }

    setVoiceError(null);
    setIsRecording(true);
    voiceRef.current = startVoiceCapture({
      onTranscript: (spokenText) => {
        setQuestionInput(spokenText);
      },
      onError: (msg) => {
        setVoiceError(msg);
      },
      onStop: () => {
        setIsRecording(false);
      },
    });
  };

  const sourceOptions =
    bundle && bundle.options.length > 0 ? bundle.options : plan.options;
  const visibleOptions = trainCancelled
    ? sourceOptions.filter((o) => o.mode !== 'public')
    : sourceOptions;
  const pickedOption = pickedRouteId
    ? visibleOptions.find((opt) => opt.id === pickedRouteId) ?? null
    : null;

  return (
    <main className="mx-auto w-full max-w-[480px] space-y-3 px-3 py-3 md:max-w-[1120px] md:px-6 md:py-4">
      {/* Compact trip summary + edit trigger */}
      <section className="rounded-2xl border border-slate-200 bg-white px-3.5 py-2.5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500">
              <span>{plan.isSample ? 'Example saved on your device' : 'Saved on your device'}</span>
              <span>·</span>
              <span className="tabular-nums">{updatedLabel}</span>
              {bundle?.hotelAreaNote && (
                <>
                  <span>·</span>
                  <span className="hidden sm:inline text-slate-600">{bundle.routeLabel}</span>
                </>
              )}
            </div>
            <p className="truncate text-sm font-semibold text-slate-900">
              {plan.flight.number ? `${plan.flight.number} · ${hotelLabel}` : routeSummaryLabel}
              {pickedOption ? ` · Picked: ${translatedTitles[pickedOption.id] ?? pickedOption.title}` : ''}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onBackToHome}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
            >
              <ArrowLeft className="h-3.5 w-3.5 text-[#0F766E]" aria-hidden="true" />
              <span>Back</span>
            </button>

            <button
              type="button"
              onClick={() => setShowEditTripForm((v) => !v)}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
            >
              <Edit3 className="h-3.5 w-3.5 text-[#0F766E]" aria-hidden="true" />
              <span>{showEditTripForm ? 'Close edit' : 'Edit trip'}</span>
            </button>

            <button
              type="button"
              onClick={() => setShowDeleteConfirm(true)}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-100 focus-visible:outline-2 focus-visible:outline-red-600"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Delete trip</span>
            </button>

            <button
              type="button"
              onClick={() => setShowDriverCard(true)}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[#0F766E] bg-teal-50 px-3 py-1.5 text-xs font-semibold text-[#0F766E] hover:bg-teal-100 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
            >
              <CreditCard className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Driver card</span>
            </button>
          </div>
        </div>

        {showEditTripForm && (
          <form
            onSubmit={(e) => void handleEditTripSubmit(e)}
            className="mt-2.5 grid grid-cols-1 gap-2 border-t border-slate-100 pt-2.5 sm:grid-cols-4"
          >
            <input
              type="text"
              value={editFlight}
              onChange={(e) => setEditFlight(e.target.value)}
              placeholder="Flight (e.g. BA 106)"
              aria-label="Edit flight number"
              className="min-h-[44px] rounded-xl border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-[#0F766E] focus:outline-none focus:ring-2 focus:ring-[#0F766E]/20"
            />
            <input
              type="text"
              value={editHotel}
              onChange={(e) => setEditHotel(e.target.value)}
              placeholder="Hotel name"
              aria-label="Edit hotel name"
              className="min-h-[44px] rounded-xl border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-[#0F766E] focus:outline-none focus:ring-2 focus:ring-[#0F766E]/20 sm:col-span-2"
            />
            <div className="flex gap-2">
              <input
                type="datetime-local"
                value={editLanding}
                onChange={(e) => setEditLanding(e.target.value)}
                aria-label="Edit arrival time"
                className="min-h-[44px] min-w-0 flex-1 rounded-xl border border-slate-300 px-2.5 py-2 text-xs text-slate-900 tabular-nums focus:border-[#0F766E] focus:outline-none focus:ring-2 focus:ring-[#0F766E]/20"
              />
              <button
                type="submit"
                disabled={isSavingTripEdit || (!editFlight.trim() && !editHotel.trim())}
                className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-xl bg-[#0F766E] px-3.5 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
              >
                {isSavingTripEdit ? 'Saving…' : 'Save'}
              </button>
            </div>
          </form>
        )}
      </section>

      {/* Quick question buttons (44px tap targets, outside bounded Chatboard) */}
      <div
        className="flex flex-wrap items-center gap-1.5"
        role="group"
        aria-label="Quick trip questions"
      >
        {QUICK_QUESTIONS.map((chip) => (
          <button
            key={chip.label}
            type="button"
            disabled={phase === 'thinking' || phase === 'streaming'}
            onClick={() =>
              void ask(
                chip.question,
                undefined,
                undefined,
                undefined,
                undefined,
                chip.event
              )
            }
            className="inline-flex min-h-[44px] shrink-0 items-center whitespace-nowrap rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-800 transition-colors hover:border-[#0F766E] hover:bg-teal-50/50 hover:text-[#0F766E] disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
          >
            {chip.label}
          </button>
        ))}
      </div>

      {/* Chatboard on top: compact, strictly bounded max-h-[180px], inner scroll for old messages, 0 Cloud calls */}
      <section
        aria-label="Chatboard"
        className="flex max-h-[180px] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs"
      >
        <div
          ref={chatScrollRef}
          aria-live="polite"
          className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-2"
        >
          {translationUnavailable && language !== 'English' && (
            <p className="text-[11px] font-medium text-amber-800" role="status">
              Translation unavailable
            </p>
          )}

          {messages.map((msg) => {
            const matchedRoute =
              msg.matchedRouteId
                ? visibleOptions.find((opt) => opt.id === msg.matchedRouteId) ?? null
                : null;
            return (
              <div
                key={msg.id}
                className={
                  msg.role === 'user'
                    ? 'ml-auto max-w-[88%] rounded-xl bg-teal-50 px-3 py-1.5 text-xs font-medium text-slate-900'
                    : 'rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs leading-relaxed text-slate-900'
                }
              >
                <p>{msg.text}</p>
                {matchedRoute && msg.role === 'assistant' && (
                  <p className="mt-1 text-[11px] font-medium text-slate-600 tabular-nums">
                    {translatedTitles[matchedRoute.id] ?? matchedRoute.title} ·{' '}
                    {formatPrice(matchedRoute.price)} · {formatDuration(matchedRoute.durationMin)}
                  </p>
                )}
                {msg.engine && msg.role === 'assistant' && (
                  <div className="mt-1.5">
                    <EngineBadge engine={msg.engine} compact offline={msg.answeredOffline} />
                    {(msg.cloudFallbackNote ?? msg.nanoCheckedNote) && (
                      <p className="mt-1 text-[11px] text-slate-500">
                        {msg.cloudFallbackNote ?? msg.nanoCheckedNote}
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {voiceError && (
          <p className="px-3 text-[11px] font-medium text-amber-900" role="alert">
            {voiceError}
          </p>
        )}

        <form
          onSubmit={handleFormSubmit}
          className="flex shrink-0 items-center gap-2 border-t border-slate-100 bg-white px-2.5 py-2"
        >
          <input
            type="text"
            value={questionInput}
            onChange={(e) => setQuestionInput(e.target.value)}
            placeholder="Ask Porter offline (cabs vs transit, 2am safety, missed stop…)"
            aria-label="Ask Porter anything about getting to your hotel"
            disabled={phase === 'thinking' || phase === 'streaming'}
            className="min-h-[44px] min-w-0 flex-1 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#0F766E] focus:outline-none focus:ring-2 focus:ring-[#0F766E]/20 disabled:bg-slate-50"
          />

          <button
            type="button"
            onClick={handleMicToggle}
            disabled={!isOnline || phase === 'thinking' || phase === 'streaming'}
            aria-label={
              !isOnline
                ? 'Needs a connection'
                : isRecording
                  ? 'Tap to stop recording'
                  : 'Speak your question'
            }
            title={!isOnline ? 'Needs a connection' : 'Speak it'}
            className={`inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1 rounded-xl border transition-colors focus-visible:outline-2 focus-visible:outline-[#0F766E] ${
              !isOnline
                ? 'cursor-not-allowed border-slate-200 bg-slate-100 text-slate-400'
                : isRecording
                  ? 'border-red-300 bg-red-50 px-2 text-red-700'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            {isRecording ? (
              <>
                <span className="h-2 w-2 rounded-full bg-red-600 animate-pulse" aria-hidden="true" />
                <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
              </>
            ) : (
              <Mic className="h-4 w-4" aria-hidden="true" />
            )}
          </button>

          <button
            type="submit"
            disabled={!questionInput.trim() || phase === 'thinking' || phase === 'streaming'}
            aria-label="Send question"
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl bg-[#0F766E] text-white transition-colors hover:bg-teal-800 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
          >
            <Send className="h-4 w-4" aria-hidden="true" />
          </button>
        </form>
      </section>
      <p className="px-1 text-[11px] text-slate-500">
        Tap a suggestion for an instant saved answer. Type or speak a question for on-device (Nano) or cloud AI.
      </p>

      {/* Compare: 3 fixed-height scrollable boxes side by side on desktop, stacked on mobile */}
      <ComparePanel
        plan={plan}
        bundle={bundle}
        bundleLoadingStatus={bundleLoadingStatus}
        isOnline={isOnline}
        pickedRouteId={pickedRouteId}
        language={language}
        quietHours={quietHours}
        trainCancelled={trainCancelled}
        translatedTitles={translatedTitles}
        onRestoreTrain={onRestoreTrain}
        onPickOption={handlePickOption}
        onRedownloadBundle={onRedownloadBundle}
        onAskAboutOption={(prefixedQuestion, optionId) =>
          ask(prefixedQuestion, undefined, optionId, undefined, undefined, undefined, true, optionId)
        }
      />
      {showDriverCard && (
        <DriverCard
          plan={plan}
          bundle={bundle}
          onClose={() => setShowDriverCard(false)}
        />
      )}

      {showDeleteConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-trip-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowDeleteConfirm(false);
          }}
        >
          <div className="w-full max-w-[360px] space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xl">
            <h2 id="delete-trip-title" className="text-base font-bold text-slate-900">
              Delete this trip?
            </h2>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowDeleteConfirm(false)}
                className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowDeleteConfirm(false);
                  onDeleteTrip();
                }}
                className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-red-600"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
};
