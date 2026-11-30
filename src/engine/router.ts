import { InferenceMode } from 'firebase/ai';
import { initFirebase } from '../firebase';
import type { EngineId, NanoStatus, ReplanOutput, TripBundle, TripPlan } from '../types';
import {
  buildNotFoundChatResponse,
  runChatHybridQuestion,
  runQuestion as runFirebaseQuestion,
} from './firebaseEngine';
import { formatReplanOutput, runTemplate } from './template';

export interface AnswerResult {
  answer: string;
  structured?: ReplanOutput;
  routeId: string | null;
  engine: EngineId;
  handoffNotice: string | null;
  aiUnavailable: boolean;
  nanoCheckedNote?: string | null;
  cloudFallbackNote?: string | null;
}

export interface RunQuestionCallbacks {
  onPhaseChange?: (phase: 'thinking' | 'streaming' | 'done') => void;
  onEngineResolved?: (engine: EngineId) => void;
  onChunk?: (partialText: string) => void;
}

async function streamTextChunks(
  fullText: string,
  onChunk?: (partialText: string) => void
): Promise<void> {
  if (!onChunk) return;
  const words = fullText.split(/(\s+)/);
  let built = '';
  const step = Math.max(1, Math.ceil(words.length / 18));
  for (let i = 0; i < words.length; i += step) {
    built += words.slice(i, i + step).join('');
    onChunk(built);
    if (i + step < words.length) {
      await new Promise((resolve) => setTimeout(resolve, 12));
    }
  }
}

export async function runRoutedQuestion(
  question: string,
  plan: TripPlan,
  options?: {
    engineOverride?: EngineId;
    callbacks?: RunQuestionCallbacks;
    pickedRouteId?: string | null;
    trainCancelled?: boolean;
    event?: string;
    bundle?: TripBundle | null;
    useHybridAi?: boolean;
    selectedOptionId?: string | null;
    nanoStatus?: NanoStatus;
    isOnline?: boolean;
  }
): Promise<AnswerResult> {
  const cleanQuestion = question.trim();
  const callbacks = options?.callbacks;

  callbacks?.onPhaseChange?.('thinking');

  const hasBundle = Boolean(options?.bundle && options.bundle.options.length > 0);
  const resolvedEngine: EngineId = hasBundle ? 'bundle' : 'template';

  const finishFromBundle = async (overrideEngine?: EngineId): Promise<AnswerResult> => {
    const tpl = runTemplate(
      cleanQuestion,
      plan,
      options?.pickedRouteId,
      options?.trainCancelled,
      options?.bundle
    );
    const engine = overrideEngine ?? resolvedEngine;
    callbacks?.onEngineResolved?.(engine);
    callbacks?.onPhaseChange?.('streaming');
    await streamTextChunks(tpl.answer, callbacks?.onChunk);
    callbacks?.onPhaseChange?.('done');
    return {
      answer: tpl.answer,
      structured: tpl.structured,
      routeId: tpl.routeId,
      engine,
      handoffNotice: null,
      aiUnavailable: false,
      nanoCheckedNote: null,
      cloudFallbackNote: null,
    };
  };

  // Explicit desktop Nano test only (#test button)
  if (options?.engineOverride === 'nano') {
    const fb = await initFirebase();
    if (fb.ai && fb.isFirebaseConfigured) {
      try {
        const fbResult = await runFirebaseQuestion(cleanQuestion, plan, options?.event, {
          pickedRouteId: options?.pickedRouteId,
          trainCancelled: options?.trainCancelled,
          mode: InferenceMode.ONLY_ON_DEVICE,
        });
        const formatted = formatReplanOutput(fbResult.answer);
        callbacks?.onEngineResolved?.(fbResult.engine);
        callbacks?.onPhaseChange?.('streaming');
        await streamTextChunks(formatted, callbacks?.onChunk);
        callbacks?.onPhaseChange?.('done');
        return {
          answer: formatted,
          structured: fbResult.answer,
          routeId: fbResult.routeId ?? null,
          engine: fbResult.engine,
          handoffNotice: null,
          aiUnavailable: false,
          nanoCheckedNote: null,
          cloudFallbackNote: null,
        };
      } catch {
        return finishFromBundle();
      }
    }
  }

  // Free-text chat & Details popup ask box: Firebase AI Logic hybrid inference
  if (options?.useHybridAi) {
    try {
      const hybridRes = await runChatHybridQuestion(cleanQuestion, plan, {
        bundle: options?.bundle,
        pickedRouteId: options?.pickedRouteId,
        selectedOptionId: options?.selectedOptionId,
        trainCancelled: options?.trainCancelled,
        nanoStatus: options?.nanoStatus,
        isOnline: options?.isOnline,
      });
      if (hybridRes) {
        callbacks?.onEngineResolved?.(hybridRes.engine);
        callbacks?.onPhaseChange?.('streaming');
        await streamTextChunks(hybridRes.answer, callbacks?.onChunk);
        callbacks?.onPhaseChange?.('done');
        return {
          answer: hybridRes.answer,
          routeId: options?.pickedRouteId ?? null,
          engine: hybridRes.engine,
          handoffNotice: null,
          aiUnavailable: false,
          nanoCheckedNote: hybridRes.nanoCheckedNote ?? null,
          cloudFallbackNote: hybridRes.cloudFallbackNote ?? null,
        };
      }
    } catch {
      // Never show an error to the user; fall back to fixed saved-plan text
    }
    const rawOptions =
      options?.bundle && Array.isArray(options.bundle.options) && options.bundle.options.length > 0
        ? options.bundle.options
        : plan.options ?? [];
    const selectedOpt = options?.selectedOptionId
      ? rawOptions.find((o) => o.id === options.selectedOptionId) ?? null
      : null;
    const notFoundText = buildNotFoundChatResponse(
      plan,
      selectedOpt,
      rawOptions,
      cleanQuestion
    );
    callbacks?.onEngineResolved?.('template');
    callbacks?.onPhaseChange?.('streaming');
    await streamTextChunks(notFoundText, callbacks?.onChunk);
    callbacks?.onPhaseChange?.('done');
    return {
      answer: notFoundText,
      routeId: options?.pickedRouteId ?? null,
      engine: 'template',
      handoffNotice: null,
      aiUnavailable: false,
      nanoCheckedNote: null,
      cloudFallbackNote: null,
    };
  }

  // Suggestion buttons and scripted actions use the existing offline router (0 Cloud calls)
  return finishFromBundle();
}
