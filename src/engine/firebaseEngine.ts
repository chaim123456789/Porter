import {
  getGenerativeModel,
  InferenceMode,
  InferenceSource,
  Schema,
  type AI,
  type GenerativeModel,
  type HybridParams,
  type Part,
  type Tool,
} from 'firebase/ai';
import { initFirebase, setLastFirebaseError } from '../firebase';
import {
  buildSeedBundleForPlan,
  calculateFareFromInputs,
  getCurrencySymbol,
  isLateNightIso,
  VERIFIED_ROUTES,
  type VerifiedRouteKey,
} from '../data/verifiedRoutes';
import type {
  BundleSource,
  EstimateBasis,
  ExtractedBooking,
  FlightLookupResult,
  NanoStatus,
  Price,
  RawFareInputs,
  ReplanOutput,
  RouteOption,
  TransitSubmode,
  TripBundle,
  TripPlan,
} from '../types';
import {
  formatDuration,
  formatPrice,
  validateChatPoundAmounts,
  validateModelAnswer,
} from './validate';
import { parseInput } from '../lib/parseInput';
import { isLikelyTouchPhone } from '../lib/device';
import {
  recordLastAiCall,
  recordLastTripCall,
  sanitizeAiError,
  setCloudRetryMessage,
  type TripCallAttemptRecord,
} from '../lib/lastAiCall';

export { isLikelyTouchPhone };

export const CLOUD_MODEL_CHAIN = [
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
] as const;

export const CLOUD_MODEL_ID = CLOUD_MODEL_CHAIN[0];
export const SEARCH_ENABLED = false;
const NANO_MODEL_LABEL = 'gemini-nano (on-device)';
const LIVE_SEARCH_AVAILABLE: boolean = false;
const FIRST_NANO_CHAT_TIMEOUT_MS = 45_000;
const ON_DEVICE_TIMEOUT_MS = 25_000;
const CLOUD_TIMEOUT_MS = 30_000;
const CLOUD_CHAIN_TOTAL_CAP_MS = 70_000;
const BUNDLE_TOTAL_CAP_MS = 70_000;
const BUNDLE_PRIMARY_TIMEOUT_MS = 40_000;
const CLOUD_TEST_TIMEOUT_MS = 60_000;
const OVERLOAD_RETRY_DELAY_MS = 3_000;
const PROBE_TIMEOUT_MS = 8_000;

let firstNanoChatCallPending = true;
let cachedNanoChatModel: GenerativeModel | null = null;
let cachedNanoChatAi: AI | null = null;
let nanoWarmUpStarted = false;
let nanoWarmUpPromise: Promise<void> | null = null;

let lastWorkingCloudModel: string | null = null;

export function getCloudModelCandidates(): string[] {
  if (
    lastWorkingCloudModel &&
    (CLOUD_MODEL_CHAIN as readonly string[]).includes(lastWorkingCloudModel)
  ) {
    return [
      lastWorkingCloudModel,
      ...CLOUD_MODEL_CHAIN.filter((m) => m !== lastWorkingCloudModel),
    ];
  }
  return [...CLOUD_MODEL_CHAIN];
}

export function getLastWorkingCloudModel(): string | null {
  return lastWorkingCloudModel;
}

export function resetCloudModelSessionForTests(): void {
  lastWorkingCloudModel = null;
}

export const REPLAN_SYSTEM_INSTRUCTION =
  'You are Porter, a calm airport-to-hotel helper. Use ONLY the JSON plan given. Never invent prices, times, platform numbers or phone numbers. If something is missing, put it in unknowns. Each step is under 15 words, max 6 steps. Plain English, no emojis. Return JSON only.';

export interface PlanContext {
  flight: {
    number: string | null;
    landingLocalISO: string | null;
  };
  airport: {
    name: string | null;
    iata: string | null;
  };
  hotel: {
    name: string | null;
    address: string | null;
    phone: string | null;
    entranceNote: string | null;
    receptionNote: string | null;
    lateArrivalPolicy: string | null;
    cancellationPolicy: string | null;
  };
  verifiedRoute: boolean;
  pickedRouteId?: string | null;
  scenario?: 'train_cancelled';
  event?: string;
  options: RouteOption[];
}

export interface FirebaseQuestionResult {
  answer: ReplanOutput;
  routeId?: string;
  engine: 'nano' | 'cloud';
  cloudFallbackUsed: boolean;
}

export interface HybridModelOptions {
  mode?: InferenceMode;
  modelId?: string;
  systemInstruction?: string;
  responseSchema?: Schema;
  responseMimeType?: string;
  tools?: Tool[];
}

const REPLAN_RESPONSE_SCHEMA = Schema.object({
  properties: {
    recommendation: Schema.string(),
    reason: Schema.string(),
    steps: Schema.array({ items: Schema.string(), maxItems: 6 }),
    fallback: Schema.string(),
    unknowns: Schema.array({ items: Schema.string() }),
    routeId: Schema.string({ nullable: true }),
  },
  optionalProperties: ['routeId'],
});

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out.`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export interface CloudAttemptEvent {
  model: string;
  attempt: number;
  overallAttempt: number;
  status: 'running' | 'pass' | 'fail';
  ms: number | null;
  detail: string | null;
  grounded?: boolean;
  groundingChunksCount?: number;
}

type CloudRetryAction = 'fatal' | 'overload' | 'timeout' | 'not_found' | 'other';

function extractHttpStatus(err: unknown): number | null {
  if (typeof err === 'object' && err !== null) {
    const rec = err as {
      status?: unknown;
      customErrorData?: { status?: unknown };
    };
    if (typeof rec.status === 'number') return rec.status;
    if (typeof rec.customErrorData?.status === 'number') {
      return rec.customErrorData.status;
    }
  }
  const msg =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : String(err ?? '');
  const bracketMatch = msg.match(/\[(\d{3})\b/);
  if (bracketMatch) return Number(bracketMatch[1]);
  const httpMatch = msg.match(/\bHTTP\s+(\d{3})\b/i);
  if (httpMatch) return Number(httpMatch[1]);
  return null;
}

export function classifyCloudRetryAction(err: unknown): CloudRetryAction {
  const status = extractHttpStatus(err);
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : String(err ?? '');
  const lower = raw.toLowerCase();

  // 400, 401, 403 (including App Check): stop at once, do not retry
  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    lower.includes('app check') ||
    lower.includes('appcheck') ||
    lower.includes('app-check') ||
    lower.includes('recaptcha') ||
    lower.includes('permission_denied') ||
    lower.includes('permission-denied') ||
    lower.includes('unauthenticated') ||
    lower.includes('api key not valid') ||
    lower.includes('api_key_invalid')
  ) {
    return 'fatal';
  }

  // Timeout: 1 try only, move to next model straight away
  if (lower.includes('timed out') || status === 408 || status === 504) {
    return 'timeout';
  }

  // 404 model-not-found: skip to next model with no wait
  if (
    status === 404 ||
    lower.includes('is not found') ||
    lower.includes('model not found') ||
    lower.includes('not supported for generatecontent')
  ) {
    return 'not_found';
  }

  // 500, 503, 429 ("high demand" / overloaded): try model up to 2 times, 3s wait between tries
  if (
    status === 500 ||
    status === 503 ||
    status === 429 ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('resource exhausted') ||
    lower.includes('resource_exhausted') ||
    lower.includes('too many requests') ||
    lower.includes('service unavailable') ||
    lower.includes('rate limit')
  ) {
    return 'overload';
  }

  return 'other';
}

function defaultWait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface RunCloudWithRetryOptions {
  perTryTimeoutMs?: number;
  totalCapMs?: number | null;
  retryDelayMs?: number;
  waitFn?: (ms: number) => Promise<void>;
  candidates?: string[];
  initialAttempts?: number;
  initialRawError?: string | null;
  startedAtMs?: number;
  onAttempt?: (event: CloudAttemptEvent) => void;
  formatPassDetail?: (value: unknown) => string | null;
}

export interface RunCloudWithRetryResult<T> {
  value: T;
  model: string;
  attempts: number;
  lastFailureRawError: string | null;
}

export async function runCloudWithRetry<T>(
  operation: (modelId: string, tryTimeoutMs: number) => Promise<T>,
  options: RunCloudWithRetryOptions = {}
): Promise<RunCloudWithRetryResult<T>> {
  const perTryTimeoutMs = options.perTryTimeoutMs ?? CLOUD_TIMEOUT_MS;
  const totalCapMs =
    options.totalCapMs === undefined ? CLOUD_CHAIN_TOTAL_CAP_MS : options.totalCapMs;
  const retryDelayMs = options.retryDelayMs ?? OVERLOAD_RETRY_DELAY_MS;
  const waitFn = options.waitFn ?? defaultWait;
  const candidates = options.candidates ?? getCloudModelCandidates();
  const startedAt = options.startedAtMs ?? Date.now();
  const deadline = totalCapMs !== null ? startedAt + totalCapMs : null;

  let overallAttempt = options.initialAttempts ?? 0;
  let lastFailureRawError: string | null = options.initialRawError ?? null;
  let lastError: unknown = null;
  let lastTriedModel = candidates[0] ?? CLOUD_MODEL_ID;

  try {
    for (let mIdx = 0; mIdx < candidates.length; mIdx += 1) {
      const modelId = candidates[mIdx];
      lastTriedModel = modelId;

      for (let attemptOnModel = 1; attemptOnModel <= 2; attemptOnModel += 1) {
        if (deadline !== null) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            const capErr =
              lastError instanceof Error
                ? lastError
                : new Error('Cloud AI timed out.');
            throw capErr;
          }
        }

        overallAttempt += 1;
        const attemptStart = Date.now();
        options.onAttempt?.({
          model: modelId,
          attempt: attemptOnModel,
          overallAttempt,
          status: 'running',
          ms: null,
          detail: null,
        });

        const tryTimeout =
          deadline !== null
            ? Math.max(1, Math.min(perTryTimeoutMs, deadline - Date.now()))
            : perTryTimeoutMs;

        try {
          const value = await operation(modelId, tryTimeout);
          const ms = Date.now() - attemptStart;
          lastWorkingCloudModel = modelId;
          setLastFirebaseError(null);
          recordLastAiCall({
            source: 'Cloud',
            model: modelId,
            ok: true,
            attempts: overallAttempt,
            rawError: lastFailureRawError,
          });
          options.onAttempt?.({
            model: modelId,
            attempt: attemptOnModel,
            overallAttempt,
            status: 'pass',
            ms,
            detail: options.formatPassDetail?.(value) ?? null,
          });
          return {
            value,
            model: modelId,
            attempts: overallAttempt,
            lastFailureRawError,
          };
        } catch (err) {
          const ms = Date.now() - attemptStart;
          lastError = err;
          const raw = sanitizeAiError(err);
          lastFailureRawError = raw;
          options.onAttempt?.({
            model: modelId,
            attempt: attemptOnModel,
            overallAttempt,
            status: 'fail',
            ms,
            detail: raw,
          });

          const action = classifyCloudRetryAction(err);
          if (action === 'fatal') {
            setLastFirebaseError(raw);
            recordLastAiCall({
              source: 'Cloud',
              model: modelId,
              ok: false,
              attempts: overallAttempt,
              rawError: raw,
            });
            throw err;
          }

          if (action === 'overload' && attemptOnModel === 1) {
            if (deadline !== null && deadline - Date.now() <= retryDelayMs) {
              // Not enough time in total cap to wait and retry this model
              break;
            }
            await waitFn(retryDelayMs);
            continue;
          }

          // Timeout (1 try), 404 (skip), 2nd overload try, or other: move to next model with no wait
          break;
        }
      }
    }

    setLastFirebaseError(lastFailureRawError);
    recordLastAiCall({
      source: 'Cloud',
      model: lastTriedModel,
      ok: false,
      attempts: Math.max(1, overallAttempt),
      rawError: lastFailureRawError ?? lastError,
    });
    throw (lastError ?? new Error('All Cloud AI models failed.'));
  } finally {
    setCloudRetryMessage(null);
  }
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    return null;
  }
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function cleanNullableString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null' || trimmed.toLowerCase() === 'not found') {
    return null;
  }
  return trimmed;
}

// isLikelyTouchPhone imported from ../lib/device

export function buildPlanContext(
  plan: TripPlan,
  pickedRouteId?: string | null,
  trainCancelled?: boolean,
  event?: string
): PlanContext {
  const options = trainCancelled
    ? plan.options.filter((o) => o.mode !== 'public')
    : plan.options;
  return {
    flight: {
      number: plan.flight.number,
      landingLocalISO: plan.flight.landingLocalISO,
    },
    airport: {
      name: plan.airport.name,
      iata: plan.airport.iata,
    },
    hotel: {
      name: plan.hotel.name,
      address: plan.hotel.address,
      phone: plan.hotel.phone,
      entranceNote: plan.hotel.entranceNote,
      receptionNote: plan.hotel.receptionNote,
      lateArrivalPolicy: plan.hotel.lateArrivalPolicy,
      cancellationPolicy: plan.hotel.cancellationPolicy,
    },
    verifiedRoute: plan.verifiedRoute,
    ...(pickedRouteId ? { pickedRouteId } : {}),
    ...(trainCancelled ? { scenario: 'train_cancelled' as const } : {}),
    ...(event ? { event } : {}),
    options,
  };
}

export async function getHybridModel(
  options: HybridModelOptions = {},
  aiInstanceOverride?: AI | null,
  modelId: string = options.modelId ?? CLOUD_MODEL_ID
): Promise<GenerativeModel> {
  const aiInstance = aiInstanceOverride ?? (await initFirebase()).ai;
  if (!aiInstance) {
    throw new Error("AI isn't configured");
  }

  const mode = options.mode ?? InferenceMode.PREFER_ON_DEVICE;
  const systemInstruction = options.systemInstruction;

  const hybridParams: HybridParams = {
    mode,
    onDeviceParams: {
      createOptions: {
        expectedInputs: [{ type: 'text', languages: ['en'] }],
        expectedOutputs: [{ type: 'text', languages: ['en'] }],
        ...(systemInstruction
          ? {
              initialPrompts: [
                {
                  role: 'system',
                  content: [{ type: 'text', value: systemInstruction }],
                },
              ],
            }
          : {}),
      },
    },
    inCloudParams: {
      model: modelId,
      ...(systemInstruction ? { systemInstruction } : {}),
      ...(options.tools ? { tools: options.tools } : {}),
      ...(options.responseMimeType || options.responseSchema
        ? {
            generationConfig: {
              ...(options.responseMimeType
                ? { responseMimeType: options.responseMimeType }
                : {}),
              ...(options.responseSchema
                ? { responseSchema: options.responseSchema }
                : {}),
            },
          }
        : {}),
    },
  };

  return getGenerativeModel(aiInstance, hybridParams);
}

function stripEmoji(text: string): string {
  return text.replace(/\p{Extended_Pictographic}/gu, '').replace(/\s+/g, ' ').trim();
}

function validateAndBuildReplanOutput(
  rawText: string,
  planJson: string,
  question: string,
  plan: TripPlan,
  trainCancelled?: boolean
): { answer: ReplanOutput; routeId?: string } {
  const parsed = extractJsonObject(rawText);
  if (!parsed) {
    throw new Error('Invalid JSON response from Firebase AI.');
  }

  const rawRec = typeof parsed.recommendation === 'string' ? parsed.recommendation : '';
  const rawReason = typeof parsed.reason === 'string' ? parsed.reason : '';
  const rawFallback = typeof parsed.fallback === 'string' ? parsed.fallback : '';
  const rawSteps = Array.isArray(parsed.steps)
    ? parsed.steps.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];
  const rawUnknowns = Array.isArray(parsed.unknowns)
    ? parsed.unknowns.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
    : [];

  if (!rawRec.trim()) {
    throw new Error('Missing recommendation from Firebase AI.');
  }

  const recommendation = stripEmoji(
    validateModelAnswer(rawRec, planJson, question).text
  );
  const reason = stripEmoji(
    validateModelAnswer(rawReason || 'Chosen from your saved trip plan.', planJson, question).text
  );
  const fallback = stripEmoji(
    validateModelAnswer(
      rawFallback || 'Ask at the staffed airport information desk or call your hotel.',
      planJson,
      question
    ).text
  );
  const steps = rawSteps.slice(0, 6).map((s) =>
    stripEmoji(validateModelAnswer(s, planJson, question).text)
  );
  const unknowns = rawUnknowns.map((u) =>
    stripEmoji(validateModelAnswer(u, planJson, question).text)
  );

  const routeId =
    typeof parsed.routeId === 'string' && parsed.routeId.trim()
      ? parsed.routeId.trim()
      : undefined;

  if (trainCancelled) {
    if (routeId) {
      const picked = plan.options.find((o) => o.id === routeId);
      if (picked && picked.mode === 'public') {
        throw new Error('Model recommended a cancelled train route.');
      }
    }
    const combined = `${recommendation} ${reason} ${steps.join(' ')}`;
    if (
      /\b(train is running|trains are running|rail is running|take the (?:airport )?(?:train|rail|elizabeth line|heathrow express|piccadilly|monorail|keikyu|airport rail link))\b/i.test(
        combined
      )
    ) {
      throw new Error('Model claimed cancelled train service is running.');
    }
  }

  return {
    answer: {
      recommendation,
      reason,
      steps,
      fallback,
      unknowns,
    },
    ...(routeId ? { routeId } : {}),
  };
}

export async function runQuestion(
  question: string,
  plan: TripPlan,
  event?: string,
  options?: {
    pickedRouteId?: string | null;
    trainCancelled?: boolean;
    mode?: InferenceMode;
  }
): Promise<FirebaseQuestionResult> {
  const fb = await initFirebase();
  if (!fb.ai || !fb.isFirebaseConfigured) {
    throw new Error("AI isn't configured");
  }

  const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine;
  const requestedMode = !isOnline
    ? InferenceMode.ONLY_ON_DEVICE
    : options?.mode ?? InferenceMode.PREFER_ON_DEVICE;

  const planContext = buildPlanContext(
    plan,
    options?.pickedRouteId,
    options?.trainCancelled,
    event
  );
  const planJson = JSON.stringify(planContext);

  const prompt = [
    REPLAN_SYSTEM_INSTRUCTION,
    'Return ONLY JSON matching {"recommendation": string, "reason": string, "steps": string[], "fallback": string, "unknowns": string[], "routeId": string|null}.',
    `Plan JSON:\n${planJson}`,
    event ? `Event: ${event}` : '',
    `Traveler question: ${question.trim()}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const invokeMode = async (
    mode: InferenceMode,
    timeoutMs: number,
    modelId: string = CLOUD_MODEL_ID
  ) => {
    const model = await getHybridModel(
      {
        mode,
        modelId,
        systemInstruction: REPLAN_SYSTEM_INSTRUCTION,
        responseMimeType: 'application/json',
        responseSchema: REPLAN_RESPONSE_SCHEMA,
      },
      fb.ai,
      modelId
    );
    const result = await withTimeout(
      model.generateContent(prompt),
      timeoutMs,
      mode === InferenceMode.ONLY_ON_DEVICE ? 'On-device model' : 'Cloud model'
    );
    const source = result?.response?.inferenceSource;
    const rawText = result?.response?.text?.() ?? '';
    const validated = validateAndBuildReplanOutput(
      rawText,
      planJson,
      question,
      plan,
      options?.trainCancelled
    );
    return { source, validated };
  };

  if (requestedMode === InferenceMode.ONLY_ON_DEVICE) {
    try {
      const { validated } = await invokeMode(
        InferenceMode.ONLY_ON_DEVICE,
        ON_DEVICE_TIMEOUT_MS
      );
      setLastFirebaseError(null);
      recordLastAiCall({
        source: 'Nano',
        model: NANO_MODEL_LABEL,
        ok: true,
        attempts: 1,
      });
      return {
        answer: validated.answer,
        routeId: validated.routeId,
        engine: 'nano',
        cloudFallbackUsed: false,
      };
    } catch (err) {
      setLastFirebaseError(sanitizeAiError(err));
      recordLastAiCall({
        source: 'Nano',
        model: NANO_MODEL_LABEL,
        ok: false,
        attempts: 1,
        rawError: err,
      });
      throw err;
    }
  }

  if (requestedMode === InferenceMode.ONLY_IN_CLOUD) {
    if (!isOnline) {
      throw new Error('Cloud AI requires an internet connection.');
    }
    const cloudOutcome = await runCloudWithRetry(async (modelId, tryTimeout) => {
      const { validated } = await invokeMode(
        InferenceMode.ONLY_IN_CLOUD,
        tryTimeout,
        modelId
      );
      return validated;
    });
    return {
      answer: cloudOutcome.value.answer,
      routeId: cloudOutcome.value.routeId,
      engine: 'cloud',
      cloudFallbackUsed: false,
    };
  }

  // Online PREFER_ON_DEVICE hybrid inference
  const candidates = getCloudModelCandidates();
  const firstModel = candidates[0] ?? CLOUD_MODEL_ID;
  const startedAtMs = Date.now();

  try {
    const { source, validated } = await invokeMode(
      InferenceMode.PREFER_ON_DEVICE,
      CLOUD_TIMEOUT_MS,
      firstModel
    );

    if (source === InferenceSource.ON_DEVICE) {
      setLastFirebaseError(null);
      recordLastAiCall({
        source: 'Nano',
        model: NANO_MODEL_LABEL,
        ok: true,
        attempts: 1,
      });
      return {
        answer: validated.answer,
        routeId: validated.routeId,
        engine: 'nano',
        cloudFallbackUsed: false,
      };
    }

    if (source === InferenceSource.IN_CLOUD) {
      lastWorkingCloudModel = firstModel;
      setLastFirebaseError(null);
      recordLastAiCall({
        source: 'Cloud',
        model: firstModel,
        ok: true,
        attempts: 1,
      });
      return {
        answer: validated.answer,
        routeId: validated.routeId,
        engine: 'cloud',
        cloudFallbackUsed: true,
      };
    }

    // Defensive explicit handoff if inferenceSource is absent
    try {
      const onDevice = await invokeMode(
        InferenceMode.ONLY_ON_DEVICE,
        ON_DEVICE_TIMEOUT_MS
      );
      setLastFirebaseError(null);
      recordLastAiCall({
        source: 'Nano',
        model: NANO_MODEL_LABEL,
        ok: true,
        attempts: 1,
      });
      return {
        answer: onDevice.validated.answer,
        routeId: onDevice.validated.routeId,
        engine: 'nano',
        cloudFallbackUsed: false,
      };
    } catch {
      const cloudOutcome = await runCloudWithRetry(
        async (modelId, tryTimeout) => {
          const { validated: cloudValidated } = await invokeMode(
            InferenceMode.ONLY_IN_CLOUD,
            tryTimeout,
            modelId
          );
          return cloudValidated;
        },
        { startedAtMs }
      );
      return {
        answer: cloudOutcome.value.answer,
        routeId: cloudOutcome.value.routeId,
        engine: 'cloud',
        cloudFallbackUsed: true,
      };
    }
  } catch (err) {
    const action = classifyCloudRetryAction(err);
    const raw = sanitizeAiError(err);
    if (action === 'fatal') {
      setLastFirebaseError(raw);
      recordLastAiCall({
        source: 'Cloud',
        model: firstModel,
        ok: false,
        attempts: 1,
        rawError: raw,
      });
      throw err;
    }

    // Fall back into Cloud retry chain within remaining 70s total cap
    const remainingCandidates =
      action === 'overload' ? candidates : candidates.slice(1);
    const retryList =
      remainingCandidates.length > 0 ? remainingCandidates : candidates;

    const cloudOutcome = await runCloudWithRetry(
      async (modelId, tryTimeout) => {
        const { validated } = await invokeMode(
          InferenceMode.ONLY_IN_CLOUD,
          tryTimeout,
          modelId
        );
        return validated;
      },
      {
        candidates: retryList,
        initialAttempts: 1,
        initialRawError: raw,
        startedAtMs,
      }
    );
    return {
      answer: cloudOutcome.value.answer,
      routeId: cloudOutcome.value.routeId,
      engine: 'cloud',
      cloudFallbackUsed: true,
    };
  }
}

export const CHAT_NANO_FIRST_WHEN_ONLINE = false;

export const CHAT_NOT_FOUND_TEXT = "That detail isn't in your saved trip info yet.";
export const CHAT_GENERAL_GUIDE_PREFIX =
  'General guide (not from your saved trip info): ';
export const CHAT_GENERAL_GUIDE_SUFFIX = 'Check with the provider to be sure.';

export const CHAT_HYBRID_SYSTEM_INSTRUCTION = [
  'You are Porter, a calm airport-to-hotel helper.',
  'Return ONLY a JSON object with keys: {"foundInContext": boolean, "evidence": string, "answer": string, "isAboutSpecificCompany": boolean, "generalAnswer": string}.',
  '1) Check the saved Trip Bundle context first. If it answers the question, set foundInContext to true, copy an exact word-for-word quote from the context into evidence, write answer in 1 to 3 sentences answering the question from the context only, set isAboutSpecificCompany appropriately, and set generalAnswer to "".',
  '2) If the saved Trip Bundle context does NOT contain the fact asked about, set foundInContext to false, evidence to "", and answer to "".',
  '3) Set isAboutSpecificCompany to true if the question asks about a specific company, operator, airline, or hotel\'s seats, fees, policies, opening hours, contact details, or prices; otherwise set isAboutSpecificCompany to false.',
  '4) Only when foundInContext is false AND isAboutSpecificCompany is false, put a concise general travel guide in generalAnswer (maximum 60 words, plain English, no currency amounts, no phone numbers, and no web addresses or domain names). Otherwise set generalAnswer to "".',
  'Give a recommendation ONLY if the user asks which option to choose or what to do.',
  'Never invent a price, time, phone number, or website. No markdown headers, no emojis.',
].join(' ');

const CHAT_HONESTY_RESPONSE_SCHEMA = Schema.object({
  properties: {
    foundInContext: Schema.boolean(),
    evidence: Schema.string(),
    answer: Schema.string(),
    isAboutSpecificCompany: Schema.boolean(),
    generalAnswer: Schema.string(),
  },
});

const MAX_CHAT_CONTEXT_CHARS = 14000;

function stripSensitiveDetails(raw: string): string {
  return raw
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted]')
    .replace(/(?:\+?\d[\d\s().-]{6,}\d)/g, '[redacted]')
    .trim();
}

function formatOptionContextLine(
  opt: RouteOption,
  pickedRouteId?: string | null,
  detailLevel: 'full' | 'compact' | 'deduped' | 'minimal' | 'lean' = 'full',
  redactUserNotes = false,
  dedupePool?: Set<string>
): string {
  const cleanText = (val: string): string =>
    redactUserNotes ? stripSensitiveDetails(val) : val.trim();

  const isOfficial =
    opt.priceStatus === 'official' ||
    opt.price?.researchStatus === 'official' ||
    (opt.estimateBasis === 'grounded' && opt.price?.status === 'verified');

  const priceText = opt.price
    ? opt.price.min === 0 && opt.price.max === 0
      ? 'Free'
      : `${isOfficial ? 'Official ' : 'Estimated '}${formatPrice(opt.price)}`
    : 'Price: check with the provider';
  const priceNote = opt.priceNote ?? opt.price?.note ?? null;
  const timeText =
    detailLevel !== 'lean' && opt.durationNote
      ? `${formatDuration(opt.durationMin)} (${opt.durationNote})`
      : formatDuration(opt.durationMin);

  const notes: string[] = [];
  if (opt.providerName) notes.push(`Provider: ${opt.providerName}`);
  if (opt.id === pickedRouteId) notes.push('Picked by traveller');
  if (opt.recommended) notes.push('Recommended');
  if (detailLevel === 'full' && opt.recommendedReason) {
    notes.push(cleanText(opt.recommendedReason));
  }
  if (opt.phone) {
    const phonePieces = [opt.phone];
    if (opt.phone2) phonePieces.push(opt.phone2);
    const noteSuffix =
      detailLevel !== 'lean' && opt.phoneNote ? ` (${opt.phoneNote})` : '';
    notes.push(`Phone: ${phonePieces.join(' / ')}${noteSuffix}`);
  }
  const savedWebsite =
    opt.website ??
    (opt.sourceUrl && /^https?:\/\//i.test(opt.sourceUrl) ? opt.sourceUrl : null) ??
    (opt.price?.source && /^https?:\/\//i.test(opt.price.source) ? opt.price.source : null);
  if (savedWebsite && /^https?:\/\//i.test(savedWebsite)) {
    notes.push(`Website: ${savedWebsite}`);
  }
  if (opt.whatsapp) notes.push(`WhatsApp: ${opt.whatsapp}`);
  if (opt.email) notes.push(`Email: ${opt.email}`);
  if (opt.hours) notes.push(`Hours: ${opt.hours}`);
  if (opt.apps && opt.apps.length > 0) notes.push(`Apps: ${opt.apps.join(', ')}`);
  if (priceNote) {
    if (dedupePool) {
      if (!dedupePool.has(`p:${priceNote}`)) {
        dedupePool.add(`p:${priceNote}`);
        notes.push(`Price note: ${priceNote}`);
      } else if (detailLevel !== 'lean') {
        notes.push('Price note: same as above');
      }
    } else {
      notes.push(`Price note: ${priceNote}`);
    }
  }
  if (opt.transfers !== null) notes.push(`${opt.transfers} transfer(s)`);
  if (opt.walkMinutes !== null) notes.push(`${opt.walkMinutes} min walk`);
  if (detailLevel === 'full') {
    if (opt.directions) notes.push(cleanText(opt.directions));
    else if (opt.steps.length > 0) notes.push(cleanText(opt.steps.slice(0, 2).join(' ')));
  }
  if (opt.hiddenFees && opt.hiddenFees.length > 0) {
    notes.push(`Fees: ${opt.hiddenFees.join(', ')}`);
  } else if (opt.noHiddenFeesConfirmed === true) {
    notes.push('No hidden fees confirmed');
  }
  if (opt.differentDropOffNote) {
    notes.push(`Drop-off elsewhere: ${opt.differentDropOffNote}`);
  }
  if (opt.mode === 'rental' && opt.insuranceIncluded !== null) {
    notes.push(opt.insuranceIncluded ? 'Insurance included' : 'Insurance not confirmed / desk cover');
  }
  if (opt.scamWarning) notes.push(cleanText(opt.scamWarning));

  const filterDedupe = (items: string[], kind: 'f' | 't'): string[] => {
    if (!dedupePool) return items;
    const out: string[] = [];
    for (const item of items) {
      const key = `${kind}:${item}`;
      if (!dedupePool.has(key)) {
        dedupePool.add(key);
        out.push(item);
      }
    }
    return out;
  };

  const rawFacts = opt.facts ?? [];
  const rawTips = opt.tips ?? [];
  const useDedupe = detailLevel === 'deduped' || detailLevel === 'minimal' || detailLevel === 'lean';
  const dedupedFacts = useDedupe ? filterDedupe(rawFacts, 'f') : rawFacts;
  const dedupedTips = useDedupe ? filterDedupe(rawTips, 't') : rawTips;

  const factsSlice =
    detailLevel === 'lean'
      ? dedupedFacts.slice(0, 1)
      : detailLevel === 'minimal'
        ? dedupedFacts.slice(0, 2)
        : dedupedFacts;
  const tipsSlice =
    detailLevel === 'lean'
      ? dedupedTips.slice(0, 1)
      : detailLevel === 'minimal'
        ? dedupedTips.slice(0, 2)
        : dedupedTips;

  const factsText = factsSlice.length > 0 ? ` Facts: ${factsSlice.join(' | ')}` : '';
  const tipsText = tipsSlice.length > 0 ? ` Tips: ${tipsSlice.join(' | ')}` : '';
  const notesText = notes.length > 0 ? ` Notes: ${notes.join('; ')}` : '';
  const modeTag = opt.submodeLabel ?? (opt.transitSubmode ? `${opt.mode}/${opt.transitSubmode}` : opt.mode);
  return `- ${opt.title} (${modeTag}) | ${priceText} | ${timeText}${notesText}${factsText}${tipsText}`;
}

const CHAT_CONTEXT_STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'am', 'be', 'been', 'being',
  'do', 'does', 'did', 'can', 'could', 'will', 'would', 'should', 'may', 'might', 'must',
  'have', 'has', 'had', 'i', 'me', 'my', 'we', 'our', 'you', 'your', 'it', 'its',
  'they', 'them', 'their', 'this', 'that', 'these', 'those', 'in', 'on', 'at', 'to',
  'for', 'of', 'with', 'from', 'by', 'about', 'as', 'into', 'like', 'through',
  'after', 'before', 'between', 'under', 'over', 'up', 'down', 'out', 'off',
  'and', 'or', 'but', 'if', 'so', 'than', 'then', 'not', 'no', 'yes',
  'what', 'which', 'who', 'whom', 'where', 'when', 'why', 'how',
  'there', 'here', 'all', 'any', 'some', 'get', 'got', 'go', 'going',
  'take', 'need', 'want', 'use', 'tell', 'please',
]);

function normalizeSeaterTokens(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b\d+[-\s]?seaters?\b/g, 'seater')
    .replace(/\bseaters?\b/g, 'seater');
}

function extractContextKeywords(text: string): string[] {
  const normalized = normalizeSeaterTokens(text);
  const rawTokens = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const tok of rawTokens) {
    if (tok.length < 2 && !/^\d$/.test(tok)) continue;
    if (CHAT_CONTEXT_STOP_WORDS.has(tok)) continue;
    if (!seen.has(tok)) {
      seen.add(tok);
      keywords.push(tok);
    }
  }
  return keywords;
}

function scoreContextKeywordOverlap(questionKeywords: string[], candidateText: string): number {
  if (questionKeywords.length === 0) return 0;
  const candidateTokens = new Set(
    normalizeSeaterTokens(candidateText).match(/[\p{L}\p{N}]+/gu) ?? []
  );
  let hits = 0;
  for (const kw of questionKeywords) {
    if (candidateTokens.has(kw)) {
      hits += 1;
    }
  }
  return hits;
}

function optionSearchableText(opt: RouteOption): string {
  return [
    opt.title,
    opt.providerName,
    opt.mode,
    opt.submodeLabel,
    opt.transitSubmode,
    opt.priceNote,
    opt.estimateNote,
    opt.price?.note,
    opt.durationNote,
    opt.directions,
    opt.hours,
    opt.dropOffLocation,
    opt.differentDropOffNote,
    opt.scamWarning,
    opt.recommendedReason,
    ...(opt.apps ?? []),
    ...(opt.hiddenFees ?? []),
    ...(opt.steps ?? []),
    ...(opt.facts ?? []),
    ...(opt.tips ?? []),
  ]
    .filter((v): v is string => Boolean(v))
    .join(' ');
}

export function buildChatBundleContext(
  plan: TripPlan,
  bundle?: TripBundle | null,
  options?: {
    pickedRouteId?: string | null;
    selectedOptionId?: string | null;
    trainCancelled?: boolean;
    question?: string;
  }
): string {
  const rawOptions =
    bundle && Array.isArray(bundle.options) && bundle.options.length > 0
      ? bundle.options
      : plan.options ?? [];
  const isResearchedExample = Boolean(bundle?.isSample || plan.isSample);
  const sanitizeUserText = (val: string): string =>
    isResearchedExample ? val.trim() : stripSensitiveDetails(val);

  const filtered = options?.trainCancelled
    ? rawOptions.filter((o) => o.mode !== 'public')
    : rawOptions;

  const selectedOption = options?.selectedOptionId
    ? rawOptions.find((o) => o.id === options.selectedOptionId) ?? null
    : null;

  const selectedLines: string[] = [];
  if (selectedOption) {
    selectedLines.push(
      "SELECTED OPTION (the user's question is about this option):",
      formatOptionContextLine(selectedOption, options?.pickedRouteId, 'full', !isResearchedExample)
    );
  }

  const airportLabel =
    [plan.airport.name, plan.airport.iata, plan.airport.country]
      .filter(Boolean)
      .join(', ') || 'Unknown airport';
  const hotelLabel =
    [plan.hotel.name, plan.hotel.address].filter(Boolean).join(' — ') ||
    'Unknown hotel';

  const headerLines: string[] = [
    `Airport: ${sanitizeUserText(airportLabel)}`,
    `Hotel: ${sanitizeUserText(hotelLabel)}`,
  ];
  if (bundle?.travellerNote) {
    headerLines.push(`Traveller: ${bundle.travellerNote}`);
  }

  const acc = bundle?.accommodation;
  if (acc) {
    const accParts: string[] = [];
    if (acc.name) accParts.push(`Name: ${acc.name}`);
    if (acc.address) accParts.push(`Address: ${acc.address}`);
    if (acc.phone) accParts.push(`Phone: ${acc.phone}`);
    if (acc.website) accParts.push(`Website: ${acc.website}`);
    if (acc.checkIn) accParts.push(`Check-in: ${acc.checkIn}`);
    if (acc.earlyCheckIn) accParts.push(`Early check-in: ${acc.earlyCheckIn}`);
    if (acc.checkOut) accParts.push(`Check-out: ${acc.checkOut}`);
    if (acc.lateCheckOut) accParts.push(`Late check-out: ${acc.lateCheckOut}`);
    if (acc.reception) accParts.push(`Reception: ${acc.reception}`);
    if (acc.luggageStorage) accParts.push(`Luggage storage: ${acc.luggageStorage}`);
    if (acc.cancellation) accParts.push(`Cancellation: ${acc.cancellation}`);
    if (acc.babyCot) accParts.push(`Baby cot: ${acc.babyCot}`);
    if (acc.nearby) accParts.push(`Nearby: ${acc.nearby}`);
    if (acc.medical) accParts.push(`Medical: ${acc.medical}`);
    if (acc.note) accParts.push(`Note: ${acc.note}`);
    if (accParts.length > 0) {
      headerLines.push(`Accommodation: ${accParts.join('; ')}`);
    }
  }

  const accSeen = new Set<string>(
    [acc?.nearby, acc?.note, acc?.checkIn, acc?.reception, acc?.cancellation]
      .filter((v): v is string => Boolean(v && v.trim()))
      .map((v) => v.trim())
  );
  const addAreaNote = (label: string, val: string | null | undefined): string | null => {
    const t = val?.trim();
    if (!t || accSeen.has(t)) return null;
    accSeen.add(t);
    return `${label}: ${t}`;
  };

  const areaNotes = [
    bundle?.routeLabel ? `Route: ${bundle.routeLabel}` : null,
    addAreaNote('Area note', bundle?.hotelAreaNote),
    addAreaNote('Check-in note', bundle?.checkInNote),
    addAreaNote('Night safety', bundle?.nightSafetyNote),
    addAreaNote('Entrance', plan.hotel.entranceNote),
    addAreaNote('Reception', plan.hotel.receptionNote),
    addAreaNote('Late arrival', plan.hotel.lateArrivalPolicy),
  ]
    .filter((line): line is string => Boolean(line))
    .map((line) => sanitizeUserText(line));

  headerLines.push(...areaNotes);
  if (options?.trainCancelled) {
    headerLines.push('Alert: Train service is marked cancelled.');
  }

  const nonSelected = selectedOption
    ? filtered.filter((o) => o.id !== selectedOption.id)
    : filtered;
  const candidateBoxes: Array<{ label: string; list: RouteOption[] }> = [
    { label: 'Public Transport', list: nonSelected.filter((o) => o.mode === 'public').slice(0, 10) },
    { label: 'Cabs & Ride-hail', list: nonSelected.filter((o) => o.mode === 'taxi').slice(0, 10) },
    { label: 'Car Rental', list: nonSelected.filter((o) => o.mode === 'rental').slice(0, 10) },
  ];

  const questionKeywords = options?.question
    ? extractContextKeywords(options.question)
    : [];

  const scoredFaqs = (bundle?.faq ?? []).map((item, idx) => ({
    item,
    idx,
    score: scoreContextKeywordOverlap(questionKeywords, `${item.q} ${item.a}`),
  }));
  const scoredGuides = (bundle?.guide ?? []).map((item, idx) => ({
    item,
    idx,
    score: scoreContextKeywordOverlap(questionKeywords, `${item.topic} ${item.text}`),
  }));
  const allBoxOptions = candidateBoxes.flatMap((box) => box.list);
  const scoredOptions = allBoxOptions.map((opt, idx) => ({
    opt,
    idx,
    score: scoreContextKeywordOverlap(questionKeywords, optionSearchableText(opt)),
  }));

  const topFaqs =
    questionKeywords.length > 0
      ? [...scoredFaqs]
          .filter((entry) => entry.score > 0)
          .sort((a, b) => b.score - a.score || a.idx - b.idx)
          .slice(0, 3)
      : [];
  const topGuides =
    questionKeywords.length > 0
      ? [...scoredGuides]
          .filter((entry) => entry.score > 0)
          .sort((a, b) => b.score - a.score || a.idx - b.idx)
          .slice(0, 1)
      : [];
  const topOptions =
    questionKeywords.length > 0
      ? [...scoredOptions]
          .filter((entry) => entry.score > 0)
          .sort((a, b) => b.score - a.score || a.idx - b.idx)
          .slice(0, 3)
      : [];

  const mostRelevantLines: string[] = [];
  if (topFaqs.length > 0 || topGuides.length > 0 || topOptions.length > 0) {
    mostRelevantLines.push('MOST RELEVANT:');
    if (topFaqs.length > 0) {
      mostRelevantLines.push('FAQ:');
      for (const { item } of topFaqs) {
        mostRelevantLines.push(`- Q: ${item.q} A: ${item.a}`);
      }
    }
    if (topGuides.length > 0) {
      mostRelevantLines.push('Guide:');
      for (const { item } of topGuides) {
        mostRelevantLines.push(`- ${item.topic}: ${item.text}`);
      }
    }
    if (topOptions.length > 0) {
      mostRelevantLines.push('Options:');
      for (const { opt } of topOptions) {
        mostRelevantLines.push(
          formatOptionContextLine(opt, options?.pickedRouteId, 'full', !isResearchedExample)
        );
      }
    }
  }

  const topFaqIndices = new Set(topFaqs.map((entry) => entry.idx));
  const topGuideIndices = new Set(topGuides.map((entry) => entry.idx));
  const topOptionIds = new Set(topOptions.map((entry) => entry.opt.id));

  const optionScoreById = new Map<string, number>(
    scoredOptions.map((entry) => [entry.opt.id, entry.score])
  );
  const boxes = candidateBoxes.map((box) => {
    const remaining = box.list.filter((opt) => !topOptionIds.has(opt.id));
    if (questionKeywords.length > 0) {
      remaining.sort(
        (a, b) => (optionScoreById.get(b.id) ?? 0) - (optionScoreById.get(a.id) ?? 0)
      );
    }
    return { label: box.label, list: remaining };
  });

  const renderOptionsBlock = (
    detailLevel: 'full' | 'compact' | 'deduped' | 'minimal' | 'lean'
  ): string[] => {
    const lines: string[] = [];
    for (const box of boxes) {
      if (box.list.length === 0) continue;
      lines.push(`${box.label}:`);
      const boxPool =
        detailLevel === 'deduped' || detailLevel === 'minimal' || detailLevel === 'lean'
          ? new Set<string>()
          : undefined;
      for (const opt of box.list) {
        lines.push(
          formatOptionContextLine(
            opt,
            options?.pickedRouteId,
            detailLevel,
            !isResearchedExample,
            boxPool
          )
        );
      }
    }
    return lines;
  };

  const remainingGuides = scoredGuides
    .filter((entry) => !topGuideIndices.has(entry.idx))
    .sort((a, b) => (questionKeywords.length > 0 ? b.score - a.score || a.idx - b.idx : a.idx - b.idx));
  const remainingFaqs = scoredFaqs
    .filter((entry) => !topFaqIndices.has(entry.idx))
    .sort((a, b) => (questionKeywords.length > 0 ? b.score - a.score || a.idx - b.idx : a.idx - b.idx));
  const orderedCabFacts = (bundle?.cabCommonFacts ?? [])
    .map((text, idx) => ({
      text,
      idx,
      score: scoreContextKeywordOverlap(questionKeywords, text),
    }))
    .sort((a, b) => (questionKeywords.length > 0 ? b.score - a.score || a.idx - b.idx : a.idx - b.idx));
  const orderedRentalFacts = (bundle?.rentalCommonFacts ?? [])
    .map((text, idx) => ({
      text,
      idx,
      score: scoreContextKeywordOverlap(questionKeywords, text),
    }))
    .sort((a, b) => (questionKeywords.length > 0 ? b.score - a.score || a.idx - b.idx : a.idx - b.idx));

  const guideLines: string[] =
    remainingGuides.length > 0
      ? ['Guide:', ...remainingGuides.map((g) => `- ${g.item.topic}: ${g.item.text}`)]
      : [];
  const faqLines: string[] =
    remainingFaqs.length > 0
      ? ['FAQ:', ...remainingFaqs.map((f) => `- Q: ${f.item.q} A: ${f.item.a}`)]
      : [];
  const cabCommonLines: string[] =
    orderedCabFacts.length > 0
      ? ['Cabs common facts:', ...orderedCabFacts.map((f) => `- ${f.text}`)]
      : [];
  const rentalCommonLines: string[] =
    orderedRentalFacts.length > 0
      ? ['Rental common facts:', ...orderedRentalFacts.map((f) => `- ${f.text}`)]
      : [];

  const assemble = (
    optLines: string[],
    gLines: string[],
    fLines: string[],
    cLines: string[],
    rLines: string[]
  ): string =>
    [
      ...selectedLines,
      ...mostRelevantLines,
      ...headerLines,
      ...optLines,
      ...gLines,
      ...fLines,
      ...cLines,
      ...rLines,
    ].join('\n');

  // Pass 1: everything intact
  let result = assemble(
    renderOptionsBlock('full'),
    guideLines,
    faqLines,
    cabCommonLines,
    rentalCommonLines
  );
  if (result.length <= MAX_CHAT_CONTEXT_CHARS) return result;

  // Pass 2: trim non-selected directions/steps/recommendedReason
  result = assemble(
    renderOptionsBlock('compact'),
    guideLines,
    faqLines,
    cabCommonLines,
    rentalCommonLines
  );
  if (result.length <= MAX_CHAT_CONTEXT_CHARS) return result;

  // Pass 3: keep every fact/tip verbatim once per box, omit exact sibling duplicates
  const dedupedOptions = renderOptionsBlock('deduped');
  result = assemble(dedupedOptions, guideLines, faqLines, cabCommonLines, rentalCommonLines);
  if (result.length <= MAX_CHAT_CONTEXT_CHARS) return result;

  // Pass 4: cap non-selected option unique facts/tips to 2 each while keeping all bundle sections
  const minimalOptions = renderOptionsBlock('minimal');
  result = assemble(minimalOptions, guideLines, faqLines, cabCommonLines, rentalCommonLines);
  if (result.length <= MAX_CHAT_CONTEXT_CHARS) return result;

  // Pass 4b: lean non-selected option unique facts/tips (1 each) to preserve bundle guide, faq, and common facts
  const leanOptions = renderOptionsBlock('lean');
  result = assemble(leanOptions, guideLines, faqLines, cabCommonLines, rentalCommonLines);
  if (result.length <= MAX_CHAT_CONTEXT_CHARS) return result;

  // Pass 5: trim least-important tail items proportionally while keeping MOST RELEVANT intact
  const trimmedRentalCommon = [...rentalCommonLines];
  const trimmedCabCommon = [...cabCommonLines];
  const trimmedFaq = [...faqLines];
  const trimmedGuide = [...guideLines];
  const popSectionItem = (arr: string[]) => {
    if (arr.length > 0) {
      arr.pop();
      if (arr.length === 1) arr.pop();
    }
  };
  while (
    (trimmedRentalCommon.length > 0 ||
      trimmedCabCommon.length > 0 ||
      trimmedFaq.length > 0 ||
      trimmedGuide.length > 0) &&
    assemble(leanOptions, trimmedGuide, trimmedFaq, trimmedCabCommon, trimmedRentalCommon)
      .length > MAX_CHAT_CONTEXT_CHARS
  ) {
    if (trimmedFaq.length > 10) {
      popSectionItem(trimmedFaq);
    } else if (trimmedRentalCommon.length > 4) {
      popSectionItem(trimmedRentalCommon);
    } else if (trimmedCabCommon.length > 4) {
      popSectionItem(trimmedCabCommon);
    } else if (trimmedGuide.length > 6) {
      popSectionItem(trimmedGuide);
    } else if (trimmedFaq.length > 4) {
      popSectionItem(trimmedFaq);
    } else if (trimmedRentalCommon.length > 3) {
      popSectionItem(trimmedRentalCommon);
    } else if (trimmedCabCommon.length > 3) {
      popSectionItem(trimmedCabCommon);
    } else if (trimmedGuide.length > 4) {
      popSectionItem(trimmedGuide);
    } else if (trimmedFaq.length > 0) {
      popSectionItem(trimmedFaq);
    } else if (trimmedRentalCommon.length > 0) {
      popSectionItem(trimmedRentalCommon);
    } else if (trimmedCabCommon.length > 0) {
      popSectionItem(trimmedCabCommon);
    } else if (trimmedGuide.length > 0) {
      popSectionItem(trimmedGuide);
    }
  }
  result = assemble(leanOptions, trimmedGuide, trimmedFaq, trimmedCabCommon, trimmedRentalCommon);
  if (result.length <= MAX_CHAT_CONTEXT_CHARS) return result;

  // If still over budget after trimming guide/faq/common facts, drop least relevant tail options
  const trimmedOptions = [...leanOptions];
  while (
    trimmedOptions.length > 0 &&
    assemble(trimmedOptions, trimmedGuide, trimmedFaq, trimmedCabCommon, trimmedRentalCommon)
      .length > MAX_CHAT_CONTEXT_CHARS
  ) {
    trimmedOptions.pop();
    if (trimmedOptions.length > 0 && !trimmedOptions[trimmedOptions.length - 1].startsWith('- ')) {
      trimmedOptions.pop();
    }
  }
  result = assemble(trimmedOptions, trimmedGuide, trimmedFaq, trimmedCabCommon, trimmedRentalCommon);
  if (result.length <= MAX_CHAT_CONTEXT_CHARS) return result;

  const sliced = result.slice(0, MAX_CHAT_CONTEXT_CHARS);
  const lastNewline = sliced.lastIndexOf('\n');
  return lastNewline > MAX_CHAT_CONTEXT_CHARS * 0.8 ? sliced.slice(0, lastNewline) : sliced;
}

export function buildNotFoundChatResponse(
  plan: TripPlan,
  selectedOpt?: RouteOption | null,
  rawOptions: RouteOption[] = [],
  userQuestion = ''
): string {
  const cleanUrl = (raw: string | null | undefined): string | null => {
    const t = raw?.trim();
    return t && /^https?:\/\//i.test(t) ? t : null;
  };
  const formatOptContacts = (opt: RouteOption): string | null => {
    const website =
      cleanUrl(opt.website) ?? cleanUrl(opt.sourceUrl) ?? cleanUrl(opt.price?.source);
    const parts: string[] = [];
    if (opt.phone) parts.push(`Phone: ${opt.phone}`);
    if (website) parts.push(`Website: ${website}`);
    return parts.length > 0 ? parts.join(' | ') : null;
  };

  if (selectedOpt) {
    const contactInfo = formatOptContacts(selectedOpt);
    if (contactInfo) {
      return `${CHAT_NOT_FOUND_TEXT} Check with the provider (${contactInfo}).`;
    }
    return CHAT_NOT_FOUND_TEXT;
  }

  const lowerQ = userQuestion.toLowerCase();
  if (lowerQ) {
    const matchedOpt = rawOptions.find((opt) => {
      const titleMatch = opt.title && lowerQ.includes(opt.title.toLowerCase());
      const providerMatch =
        opt.providerName && lowerQ.includes(opt.providerName.toLowerCase());
      return Boolean(titleMatch || providerMatch);
    });
    if (matchedOpt) {
      const contactInfo = formatOptContacts(matchedOpt);
      if (contactInfo) {
        return `${CHAT_NOT_FOUND_TEXT} Check with the provider (${contactInfo}).`;
      }
    }
    if (
      plan.hotel.phone &&
      /\b(hotel|reception|check.?in|late arrival|front desk)\b/i.test(lowerQ)
    ) {
      return `${CHAT_NOT_FOUND_TEXT} Hotel phone: ${plan.hotel.phone}`;
    }
  }

  return CHAT_NOT_FOUND_TEXT;
}

function generalAnswerHasCurrency(text: string): boolean {
  return (
    /[£$€¥₹₩₽฿₫₪₱]/.test(text) ||
    /\b(?:gbp|usd|eur|jpy|thb|aud|cad|chf)\s*\d|\d+(?:[.,]\d+)?\s*(?:gbp|usd|eur|jpy|thb|aud|cad|chf|pounds?|pence|dollars?|cents?|euros?|yen|baht)\b/i.test(
      text
    )
  );
}

function generalAnswerHasPhoneNumber(text: string): boolean {
  const matches = text.match(/(?:\+?\d[\d\s().-]{5,}\d)/g);
  if (!matches) return false;
  return matches.some((m) => m.replace(/\D/g, '').length >= 7);
}

function generalAnswerHasWebAddress(text: string): boolean {
  return /(?:https?:\/\/|www\.|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|co\.uk|gov\.uk|ac\.uk|org\.uk|uk|ch|io|app|gov|edu|info|biz|jp|th|eu|de|fr|au|ca|us|me|ai|dev|travel)\b)/i.test(
    text
  );
}

function capToMaxWords(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) {
    return words.join(' ');
  }
  return words.slice(0, maxWords).join(' ').replace(/[,;:-]+$/, '');
}

const SPECIFIC_COMPANY_TOPIC_RE =
  /\b(?:\d+[-\s]?)?seaters?\b|\bseats?\b|\bpric(?:e|es|ing)\b|\bcosts?\b|\bfees?\b|\bdeposits?\b|\binsurance\b|\bcancel(?:l?ed|lation|ling|s)?\b|\bpolic(?:y|ies)\b|\bphones?\b|\bnumbers?\b|\bwebsites?\b|\bvans?\b/i;

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectSavedProviderAliases(rawOptions: RouteOption[]): string[] {
  const aliases = new Set<string>();
  const skipShortOrGeneric = new Set([
    'part of',
    'licensed',
    'black cabs',
    'ride',
    'taxi',
    'rental',
  ]);
  for (const opt of rawOptions) {
    const raw = opt.providerName?.trim();
    if (!raw) continue;
    aliases.add(raw);
    const beforeParen = raw.split('(')[0]?.trim();
    if (beforeParen && beforeParen.length >= 3 && !skipShortOrGeneric.has(beforeParen.toLowerCase())) {
      aliases.add(beforeParen);
    }
    const parenInner = raw.match(/\(([^)]+)\)/)?.[1]?.trim();
    if (
      parenInner &&
      parenInner.length >= 3 &&
      !/^(part of|operated by)/i.test(parenInner) &&
      !skipShortOrGeneric.has(parenInner.toLowerCase())
    ) {
      aliases.add(parenInner);
    }
    for (const seg of raw.split('/')) {
      const cleaned = seg.trim();
      if (cleaned.length >= 3 && !skipShortOrGeneric.has(cleaned.toLowerCase())) {
        aliases.add(cleaned);
      }
    }
  }
  return Array.from(aliases);
}

export function isSpecificCompanyChatQuestion(
  userQuestion: string,
  providerNames: string[] = []
): boolean {
  if (SPECIFIC_COMPANY_TOPIC_RE.test(userQuestion)) {
    return true;
  }
  const lowerQ = userQuestion.toLowerCase();
  for (const rawName of providerNames) {
    const name = rawName.trim().toLowerCase();
    if (name.length < 2) continue;
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, 'iu');
    if (re.test(lowerQ)) {
      return true;
    }
  }
  return false;
}

export function validateStructuredChatResponse(
  rawText: string,
  contextText: string,
  userQuestion: string,
  notFoundFallback: string,
  options?: { isOnline?: boolean; providerNames?: string[] }
): { answer: string; verified: boolean; mode: 'context' | 'general' | 'not_found' } {
  const parsed = extractJsonObject(rawText);
  if (!parsed) {
    return { answer: notFoundFallback, verified: false, mode: 'not_found' };
  }

  // (a) foundInContext === true AND evidence appears word for word in the context
  if (parsed.foundInContext === true) {
    const evidence = typeof parsed.evidence === 'string' ? parsed.evidence.trim() : '';
    if (evidence.length >= 2 && contextText.includes(evidence)) {
      const rawAnswer = typeof parsed.answer === 'string' ? parsed.answer : '';
      const cleaned = stripEmoji(rawAnswer);
      if (!cleaned) {
        return { answer: notFoundFallback, verified: false, mode: 'not_found' };
      }

      const poundCheck = validateChatPoundAmounts(cleaned, contextText, userQuestion);
      if (!poundCheck.valid) {
        return { answer: notFoundFallback, verified: false, mode: 'not_found' };
      }

      const validationContext =
        poundCheck.allowedDiffTokens.length > 0
          ? `${contextText}\n${poundCheck.allowedDiffTokens.join(' ')}`
          : contextText;

      const checked = validateModelAnswer(cleaned, validationContext, userQuestion);
      if (checked.strippedCount > 0) {
        return { answer: notFoundFallback, verified: false, mode: 'not_found' };
      }

      return { answer: checked.text, verified: true, mode: 'context' };
    }
    return { answer: notFoundFallback, verified: false, mode: 'not_found' };
  }

  // (b) Online + not about a specific company + generalAnswer free of currency, phone, web address
  const isOnline =
    options?.isOnline ?? (typeof navigator === 'undefined' ? true : navigator.onLine);
  const specificGuardTriggered = isSpecificCompanyChatQuestion(
    userQuestion,
    options?.providerNames
  );
  if (isOnline && !specificGuardTriggered && parsed.isAboutSpecificCompany === false) {
    const rawGeneral =
      typeof parsed.generalAnswer === 'string' ? stripEmoji(parsed.generalAnswer) : '';
    const strippedAffixes = rawGeneral
      .replace(/^General guide \(not from your saved trip info\):\s*/i, '')
      .replace(/\s*Check with the provider to be sure\.?$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    const capped = capToMaxWords(strippedAffixes, 60);

    if (
      capped.length > 0 &&
      !generalAnswerHasCurrency(capped) &&
      !generalAnswerHasPhoneNumber(capped) &&
      !generalAnswerHasWebAddress(capped)
    ) {
      const bodyWithStop = /[.!?]$/.test(capped) ? capped : `${capped}.`;
      return {
        answer: `${CHAT_GENERAL_GUIDE_PREFIX}${bodyWithStop} ${CHAT_GENERAL_GUIDE_SUFFIX}`,
        verified: true,
        mode: 'general',
      };
    }
  }

  // (c) Offline, or specific company question, or unsafe/missing generalAnswer
  return { answer: notFoundFallback, verified: false, mode: 'not_found' };
}

function validateFreeTextChatAnswer(
  rawText: string,
  contextText: string,
  userQuestion: string
): string | null {
  const res = validateStructuredChatResponse(
    rawText,
    contextText,
    userQuestion,
    CHAT_NOT_FOUND_TEXT
  );
  return res.verified ? res.answer : null;
}

export const CHAT_NANO_CHECKED_NOT_SAVED_NOTE =
  "Nano checked your saved trip; that detail isn't saved.";

export const CHAT_CLOUD_FALLBACK_NOTE =
  'Cloud was busy or unavailable, so this is from your saved trip.';

export const NANO_CHAT_SYSTEM_INSTRUCTION =
  'Answer in at most 3 sentences, using only the saved trip text below. If it does not say, reply exactly: NOT SAVED. Never invent prices, phone numbers or web addresses.';

export const NANO_CHAT_MAX_INPUT_CHARS = 2500;
export const NANO_CHAT_RETRY_MAX_INPUT_CHARS = 1000;

function takeNanoTimeoutMs(): number {
  if (firstNanoChatCallPending) {
    firstNanoChatCallPending = false;
    return FIRST_NANO_CHAT_TIMEOUT_MS;
  }
  return ON_DEVICE_TIMEOUT_MS;
}

async function getOrCreateNanoChatModel(aiInstance: AI): Promise<GenerativeModel> {
  if (cachedNanoChatModel && cachedNanoChatAi === aiInstance) {
    return cachedNanoChatModel;
  }
  const model = await getHybridModel(
    {
      mode: InferenceMode.ONLY_ON_DEVICE,
      systemInstruction: NANO_CHAT_SYSTEM_INSTRUCTION,
    },
    aiInstance
  );
  cachedNanoChatModel = model;
  cachedNanoChatAi = aiInstance;
  return model;
}

export async function warmUpNanoChatSession(): Promise<void> {
  if (isLikelyTouchPhone()) return;
  if (nanoWarmUpStarted) {
    await (nanoWarmUpPromise ?? Promise.resolve());
    return;
  }
  nanoWarmUpStarted = true;
  nanoWarmUpPromise = (async () => {
    try {
      const fb = await initFirebase();
      if (!fb.ai || !fb.isFirebaseConfigured) {
        nanoWarmUpStarted = false;
        return;
      }
      const model = await getOrCreateNanoChatModel(fb.ai);
      await withTimeout(
        model.generateContent('Reply OK'),
        FIRST_NANO_CHAT_TIMEOUT_MS,
        'Nano warm-up'
      );
    } catch {
      // Silent background warm-up; never show anything to the user
    }
  })();
  await nanoWarmUpPromise;
}

export function buildNanoChatContext(
  plan: TripPlan,
  bundle?: TripBundle | null,
  options?: {
    pickedRouteId?: string | null;
    selectedOptionId?: string | null;
    trainCancelled?: boolean;
    question?: string;
    maxFaqs?: number;
    maxGuides?: number;
    maxOptions?: number;
    maxTotalChars?: number;
    instructionAndQuestionChars?: number;
  }
): string {
  const maxFaqs = options?.maxFaqs ?? 3;
  const maxGuides = options?.maxGuides ?? 1;
  const maxOptions = options?.maxOptions ?? 3;
  const maxTotalChars = options?.maxTotalChars ?? NANO_CHAT_MAX_INPUT_CHARS;
  const overhead = options?.instructionAndQuestionChars ?? NANO_CHAT_SYSTEM_INSTRUCTION.length + 40;
  const maxContextChars = Math.max(0, maxTotalChars - overhead);

  const rawOptions =
    bundle && Array.isArray(bundle.options) && bundle.options.length > 0
      ? bundle.options
      : plan.options ?? [];
  const isResearchedExample = Boolean(bundle?.isSample || plan.isSample);
  const sanitizeUserText = (val: string): string =>
    isResearchedExample ? val.trim() : stripSensitiveDetails(val);

  const filtered = options?.trainCancelled
    ? rawOptions.filter((o) => o.mode !== 'public')
    : rawOptions;
  const selectedOption = options?.selectedOptionId
    ? rawOptions.find((o) => o.id === options.selectedOptionId) ?? null
    : null;

  const accName = bundle?.accommodation?.name ?? plan.hotel.name;
  const accAddress = bundle?.accommodation?.address ?? plan.hotel.address;
  const accParts = [accName, accAddress]
    .filter((v): v is string => Boolean(v && v.trim()))
    .map((v) => sanitizeUserText(v));
  const accommodationLine =
    accParts.length > 0 ? `Accommodation: ${accParts.join(' — ')}` : 'Accommodation: Unknown';

  const questionKeywords = options?.question ? extractContextKeywords(options.question) : [];
  const scoredFaqs = (bundle?.faq ?? []).map((item, idx) => ({
    item,
    idx,
    score: scoreContextKeywordOverlap(questionKeywords, `${item.q} ${item.a}`),
  }));
  const scoredGuides = (bundle?.guide ?? []).map((item, idx) => ({
    item,
    idx,
    score: scoreContextKeywordOverlap(questionKeywords, `${item.topic} ${item.text}`),
  }));
  const nonSelected = selectedOption
    ? filtered.filter((o) => o.id !== selectedOption.id)
    : filtered;
  const scoredOptions = nonSelected.map((opt, idx) => ({
    opt,
    idx,
    score: scoreContextKeywordOverlap(questionKeywords, optionSearchableText(opt)),
  }));

  const topFaqs =
    maxFaqs > 0 && questionKeywords.length > 0
      ? [...scoredFaqs]
          .filter((entry) => entry.score > 0)
          .sort((a, b) => b.score - a.score || a.idx - b.idx)
          .slice(0, maxFaqs)
      : [];
  const topGuides =
    maxGuides > 0 && questionKeywords.length > 0
      ? [...scoredGuides]
          .filter((entry) => entry.score > 0)
          .sort((a, b) => b.score - a.score || a.idx - b.idx)
          .slice(0, maxGuides)
      : [];

  let topOptions: RouteOption[] = [];
  if (selectedOption) {
    topOptions.push(selectedOption);
  }
  const remainingSlots = Math.max(0, maxOptions - topOptions.length);
  if (remainingSlots > 0) {
    const matched =
      questionKeywords.length > 0
        ? [...scoredOptions]
            .filter((entry) => entry.score > 0)
            .sort((a, b) => b.score - a.score || a.idx - b.idx)
            .slice(0, remainingSlots)
            .map((entry) => entry.opt)
        : [];
    topOptions = topOptions.concat(matched);
    if (topOptions.length === 0) {
      topOptions = scoredOptions.slice(0, maxOptions).map((entry) => entry.opt);
    }
  }

  const assembleNano = (detailLevel: 'compact' | 'lean'): string => {
    const lines: string[] = [accommodationLine];
    if (topFaqs.length > 0 || topGuides.length > 0 || topOptions.length > 0) {
      lines.push('MOST RELEVANT:');
      if (topGuides.length > 0) {
        lines.push('Guide:');
        for (const { item } of topGuides) {
          lines.push(`- ${item.topic}: ${item.text}`);
        }
      }
      if (topFaqs.length > 0) {
        lines.push('FAQ:');
        for (const { item } of topFaqs) {
          lines.push(`- Q: ${item.q} A: ${item.a}`);
        }
      }
      if (topOptions.length > 0) {
        lines.push('Options:');
        for (const opt of topOptions) {
          lines.push(
            formatOptionContextLine(opt, options?.pickedRouteId, detailLevel, !isResearchedExample)
          );
        }
      }
    }
    return lines.join('\n');
  };

  let text = assembleNano('compact');
  if (text.length <= maxContextChars) return text;

  text = assembleNano('lean');
  if (text.length <= maxContextChars) return text;

  const sliced = text.slice(0, maxContextChars);
  const lastNewline = sliced.lastIndexOf('\n');
  return lastNewline > maxContextChars * 0.6 ? sliced.slice(0, lastNewline) : sliced;
}

const CURRENCY_TOKEN_RE =
  /(?:(?:[£$€¥₹₩₽฿]|CHF|GBP|USD|EUR|JPY|THB)\s?\d+(?:[.,]\d+)?(?:\s?[–-]\s?(?:[£$€¥₹₩₽฿]|CHF|GBP|USD|EUR|JPY|THB)?\s?\d+(?:[.,]\d+)?)?|\b\d+(?:[.,]\d+)?(?:\s?[–-]\s?\d+(?:[.,]\d+)?)?\s?(?:GBP|USD|EUR|JPY|THB|CHF|baht|yen|pounds?|dollars?|euros?|francs?)\b)/gi;

const WEB_ADDRESS_TOKEN_RE =
  /(?:https?:\/\/[^\s),]+|www\.[^\s),]+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|co\.uk|gov\.uk|ac\.uk|org\.uk|uk|ch|io|app|gov|edu|info|biz|jp|th|eu|de|fr|au|ca|us|me|ai|dev|travel)(?:\/[^\s),]*)?\b)/gi;

export function validateNanoPlainTextAnswer(
  rawText: string,
  nanoContext: string,
  userQuestion: string
): { valid: boolean; answer: string; rejectionReason: string | null } {
  const cleaned = stripEmoji(rawText).trim();
  if (!cleaned) {
    return { valid: false, answer: '', rejectionReason: 'Empty Nano response' };
  }

  if (/^NOT\s+SAVED\b[.!]?$/i.test(cleaned) || cleaned.toUpperCase() === 'NOT SAVED') {
    return { valid: false, answer: '', rejectionReason: 'Nano replied NOT SAVED' };
  }

  const combinedAllowedSource = `${nanoContext}\n${userQuestion}`;
  const contextCurrencyTokens = combinedAllowedSource.match(CURRENCY_TOKEN_RE) ?? [];
  const contextCurrencyNums = new Set<string>();
  const contextCurrencyUnits = new Set<string>();
  for (const tok of contextCurrencyTokens) {
    for (const num of tok.match(/\d+(?:[.,]\d+)?/g) ?? []) {
      contextCurrencyNums.add(num.replace(/,/g, ''));
    }
    for (const unit of tok.match(/[£$€¥₹₩₽฿]|CHF|GBP|USD|EUR|JPY|THB|baht|yen|pounds?|dollars?|euros?|francs?/gi) ?? []) {
      contextCurrencyUnits.add(unit.toLowerCase().replace(/s$/, ''));
    }
  }

  const answerCurrencies = cleaned.match(CURRENCY_TOKEN_RE) ?? [];
  for (const cur of answerCurrencies) {
    const nums = cur.match(/\d+(?:[.,]\d+)?/g) ?? [];
    const units = cur.match(/[£$€¥₹₩₽฿]|CHF|GBP|USD|EUR|JPY|THB|baht|yen|pounds?|dollars?|euros?|francs?/gi) ?? [];
    const normalizedDirect = combinedAllowedSource
      .toLowerCase()
      .replace(/\s+/g, '')
      .includes(cur.toLowerCase().replace(/\s+/g, ''));
    const allNumsInContext =
      nums.length > 0 && nums.every((n) => contextCurrencyNums.has(n.replace(/,/g, '')));
    const unitInContext =
      units.length === 0 ||
      units.some((u) => contextCurrencyUnits.has(u.toLowerCase().replace(/s$/, '')));
    if (!normalizedDirect && !(allNumsInContext && unitInContext)) {
      return { valid: false, answer: '', rejectionReason: 'Unverified currency amount' };
    }
  }

  const contextPhoneMatches = combinedAllowedSource.match(/(?:\+?\d[\d\s().-]{5,}\d)/g) ?? [];
  const contextPhoneDigits = new Set<string>(
    contextPhoneMatches
      .map((m) => m.replace(/\D/g, ''))
      .filter((d) => d.length >= 7)
  );
  const answerPhones = cleaned.match(/(?:\+?\d[\d\s().-]{5,}\d)/g) ?? [];
  for (const phone of answerPhones) {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 7) continue;
    const matched = Array.from(contextPhoneDigits).some(
      (ctxDigits) => ctxDigits === digits || ctxDigits.endsWith(digits) || digits.endsWith(ctxDigits)
    );
    if (!matched) {
      return { valid: false, answer: '', rejectionReason: 'Unverified phone number' };
    }
  }

  const allowedLower = combinedAllowedSource.toLowerCase();
  const answerUrls = cleaned.match(WEB_ADDRESS_TOKEN_RE) ?? [];
  for (const url of answerUrls) {
    const norm = url.toLowerCase().replace(/[.,;:!?)'"]+$/, '');
    const withoutProto = norm.replace(/^https?:\/\//, '').replace(/^www\./, '');
    const host = withoutProto.split('/')[0] ?? withoutProto;
    if (!allowedLower.includes(norm) && !allowedLower.includes(host)) {
      return { valid: false, answer: '', rejectionReason: 'Unverified web address' };
    }
  }

  const contextWords = new Set<string>(nanoContext.toLowerCase().match(/\p{L}{4,}/gu) ?? []);
  const answerWords = cleaned.toLowerCase().match(/\p{L}{4,}/gu) ?? [];
  if (answerWords.length > 0) {
    const matchedCount = answerWords.filter((w) => contextWords.has(w)).length;
    const ratio = matchedCount / answerWords.length;
    if (ratio < 0.4) {
      return {
        valid: false,
        answer: '',
        rejectionReason: `Word match ${matchedCount}/${answerWords.length} (<40%)`,
      };
    }
  }

  return { valid: true, answer: cleaned, rejectionReason: null };
}

export async function runNanoTinyOnDeviceTest(): Promise<{
  ok: boolean;
  answer: string;
  durationMs: number;
  rawError: string | null;
}> {
  const prompt = 'Reply with the word OK.';
  const startedAt = Date.now();
  const offlineNow = typeof navigator !== 'undefined' && !navigator.onLine;
  try {
    const fb = await initFirebase();
    if (!fb.ai || !fb.isFirebaseConfigured) {
      throw new Error("AI isn't configured");
    }
    const model = await getHybridModel(
      {
        mode: InferenceMode.ONLY_ON_DEVICE,
      },
      fb.ai
    );
    const timeoutMs = takeNanoTimeoutMs();
    const result = await withTimeout(
      model.generateContent(prompt),
      timeoutMs,
      'On-device Nano test'
    );
    const answer = stripEmoji(result?.response?.text?.() ?? '') || '(empty)';
    const durationMs = Date.now() - startedAt;
    recordLastAiCall({
      source: 'Nano',
      model: NANO_MODEL_LABEL,
      ok: true,
      attempts: 1,
      nanoTriedFirst: true,
      firstEngineAsked: 'Nano',
      nanoReady: true,
      nanoPassedChecks: true,
      nanoDurationMs: durationMs,
      nanoContextChars: prompt.length,
      nanoRejectionReason: null,
      offline: offlineNow,
    });
    return { ok: true, answer, durationMs, rawError: null };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const raw = sanitizeAiError(err);
    recordLastAiCall({
      source: 'Nano',
      model: NANO_MODEL_LABEL,
      ok: false,
      attempts: 1,
      rawError: raw,
      nanoTriedFirst: true,
      firstEngineAsked: 'Nano',
      nanoReady: false,
      nanoPassedChecks: false,
      nanoDurationMs: durationMs,
      nanoContextChars: prompt.length,
      nanoRejectionReason: `Nano error: ${raw}`,
      offline: offlineNow,
    });
    return { ok: false, answer: '', durationMs, rawError: raw };
  }
}

export async function runChatHybridQuestion(
  question: string,
  plan: TripPlan,
  options?: {
    bundle?: TripBundle | null;
    pickedRouteId?: string | null;
    selectedOptionId?: string | null;
    trainCancelled?: boolean;
    nanoStatus?: NanoStatus;
    isOnline?: boolean;
  }
): Promise<{
  answer: string;
  engine: 'nano' | 'cloud' | 'template';
  nanoCheckedNote?: string | null;
  cloudFallbackNote?: string | null;
} | null> {
  const cleanQuestion = question.trim();
  if (!cleanQuestion) return null;

  const contextText = buildChatBundleContext(plan, options?.bundle, {
    pickedRouteId: options?.pickedRouteId,
    selectedOptionId: options?.selectedOptionId,
    trainCancelled: options?.trainCancelled,
    question: cleanQuestion,
  });

  const rawOptions =
    options?.bundle && Array.isArray(options.bundle.options) && options.bundle.options.length > 0
      ? options.bundle.options
      : plan.options ?? [];
  const providerNames = collectSavedProviderAliases(rawOptions);
  const selectedOpt = options?.selectedOptionId
    ? rawOptions.find((o) => o.id === options.selectedOptionId) ?? null
    : null;
  const notFoundFallback = buildNotFoundChatResponse(
    plan,
    selectedOpt,
    rawOptions,
    cleanQuestion
  );

  const online =
    options?.isOnline ?? (typeof navigator === 'undefined' ? true : navigator.onLine);
  const isPhone = isLikelyTouchPhone();
  let desktopNanoReady = !isPhone && options?.nanoStatus === 'ready';
  if (!isPhone && options?.nanoStatus === 'checking') {
    const probedStatus = await probeNanoAvailability({ silent: true });
    desktopNanoReady = probedStatus === 'ready';
  }
  const tryNanoFirst = desktopNanoReady && (!online || CHAT_NANO_FIRST_WHEN_ONLINE);
  let nanoTriedFirst = false;
  let nanoTried = false;
  let nanoPassedChecks: boolean | null = null;
  let nanoFailedEvidenceCheck = false;
  const firstEngineAsked: 'Nano' | 'Cloud' | 'Saved plan' = tryNanoFirst
    ? 'Nano'
    : online
      ? 'Cloud'
      : 'Saved plan';
  let cloudReason: string | null = online
    ? null
    : desktopNanoReady
      ? null
      : 'Nano not ready';

  let nanoDurationMs: number | null = null;
  let nanoContextChars: number | null = null;
  let nanoRejectionReason: string | null = null;

  const fb = await initFirebase();
  if (!fb.ai || !fb.isFirebaseConfigured) {
    recordLastAiCall({
      source: 'saved plan',
      model: 'none',
      ok: false,
      attempts: 1,
      nanoTriedFirst: false,
      firstEngineAsked: 'Saved plan',
      nanoReady: desktopNanoReady,
      nanoPassedChecks: null,
      nanoDurationMs: null,
      nanoContextChars: null,
      nanoRejectionReason: null,
      offline: !online,
      cloudReason: online ? 'Firebase AI unavailable' : 'Offline',
    });
    return {
      answer: notFoundFallback,
      engine: 'template',
      nanoCheckedNote: null,
      cloudFallbackNote: null,
    };
  }

  const prompt = [
    `Trip Bundle context:\n${contextText}`,
    selectedOpt
      ? `This question is specifically about the SELECTED OPTION (${selectedOpt.title}). Answer about that option without switching to another option.\nTraveller question: ${cleanQuestion}`
      : `Traveller question: ${cleanQuestion}`,
  ].join('\n\n');

  const candidates = getCloudModelCandidates();
  const firstModel = candidates[0] ?? CLOUD_MODEL_ID;
  const startedAtMs = Date.now();

  const attemptNanoChat = async (
    fallbackLabel: string | null
  ): Promise<{ answer: string } | null> => {
    nanoTried = true;
    const nanoQuestionLine = selectedOpt
      ? `Question about ${selectedOpt.title}: ${cleanQuestion}`
      : `Question: ${cleanQuestion}`;
    const nanoPromptOverhead =
      NANO_CHAT_SYSTEM_INSTRUCTION.length +
      'Saved trip text:\n\n\n'.length +
      nanoQuestionLine.length;

    const invokeNanoAttempt = async (attemptMaxTotalChars: number, retryCompact: boolean) => {
      const nanoContext = buildNanoChatContext(plan, options?.bundle, {
        pickedRouteId: options?.pickedRouteId,
        selectedOptionId: options?.selectedOptionId,
        trainCancelled: options?.trainCancelled,
        question: cleanQuestion,
        maxFaqs: retryCompact ? 1 : 3,
        maxGuides: retryCompact ? 0 : 1,
        maxOptions: retryCompact ? 1 : 3,
        maxTotalChars: attemptMaxTotalChars,
        instructionAndQuestionChars: nanoPromptOverhead,
      });
      const nanoPrompt = `Saved trip text:\n${nanoContext}\n\n${nanoQuestionLine}`;
      nanoContextChars = nanoContext.length;
      const model = await getOrCreateNanoChatModel(fb.ai!);
      const timeoutMs = takeNanoTimeoutMs();
      const attemptStart = Date.now();
      const result = await withTimeout(model.generateContent(nanoPrompt), timeoutMs, 'Chat Nano');
      nanoDurationMs = Date.now() - attemptStart;
      return { rawText: result?.response?.text?.() ?? '', nanoContext };
    };

    const nanoOverallStart = Date.now();
    try {
      let nanoOutcome: { rawText: string; nanoContext: string };
      try {
        nanoOutcome = await invokeNanoAttempt(NANO_CHAT_MAX_INPUT_CHARS, false);
      } catch (firstErr) {
        const msg =
          firstErr instanceof Error ? firstErr.message : String(firstErr ?? '');
        if (/too large/i.test(msg) || /too large/i.test(sanitizeAiError(firstErr))) {
          nanoOutcome = await invokeNanoAttempt(NANO_CHAT_RETRY_MAX_INPUT_CHARS, true);
        } else {
          throw firstErr;
        }
      }

      const checked = validateNanoPlainTextAnswer(
        nanoOutcome.rawText,
        nanoOutcome.nanoContext,
        cleanQuestion
      );

      if (checked.valid) {
        nanoPassedChecks = true;
        nanoRejectionReason = null;
        setLastFirebaseError(null);
        recordLastAiCall({
          source: 'Nano',
          model: NANO_MODEL_LABEL,
          ok: true,
          attempts: 1,
          nanoTriedFirst,
          firstEngineAsked,
          nanoReady: true,
          nanoPassedChecks: true,
          nanoDurationMs,
          nanoContextChars,
          nanoRejectionReason: null,
          offline: !online,
          cloudReason: fallbackLabel,
        });
        return { answer: checked.answer };
      }

      nanoPassedChecks = false;
      nanoFailedEvidenceCheck = true;
      nanoRejectionReason = checked.rejectionReason ?? 'Nano check failed';
      cloudReason = fallbackLabel
        ? `${fallbackLabel}; ${nanoRejectionReason}`
        : nanoRejectionReason;
      recordLastAiCall({
        source: 'saved plan',
        model: NANO_MODEL_LABEL,
        ok: false,
        attempts: 1,
        nanoTriedFirst,
        firstEngineAsked,
        nanoReady: true,
        nanoPassedChecks: false,
        nanoDurationMs,
        nanoContextChars,
        nanoRejectionReason,
        offline: !online,
        cloudReason,
        rawError: online
          ? `${nanoRejectionReason}`
          : `${nanoRejectionReason} (offline)`,
      });
      return null;
    } catch (err) {
      nanoDurationMs = nanoDurationMs ?? Date.now() - nanoOverallStart;
      const raw = sanitizeAiError(err);
      nanoPassedChecks = false;
      nanoRejectionReason = `Nano error: ${raw}`;
      cloudReason = fallbackLabel ? `${fallbackLabel}; Nano failed` : 'Nano failed';
      recordLastAiCall({
        source: 'saved plan',
        model: NANO_MODEL_LABEL,
        ok: false,
        attempts: 1,
        rawError: raw,
        nanoTriedFirst,
        firstEngineAsked,
        nanoReady: true,
        nanoPassedChecks: false,
        nanoDurationMs,
        nanoContextChars,
        nanoRejectionReason,
        offline: !online,
        cloudReason,
      });
      return null;
    }
  };

  // (a) OFFLINE (or when CHAT_NANO_FIRST_WHEN_ONLINE is true): ask Nano on device first if ready
  if (tryNanoFirst) {
    nanoTriedFirst = true;
    const nanoHit = await attemptNanoChat(null);
    if (nanoHit) {
      return {
        answer: nanoHit.answer,
        engine: 'nano',
        nanoCheckedNote: null,
        cloudFallbackNote: null,
      };
    }
    if (!online) {
      return {
        answer: notFoundFallback,
        engine: 'template',
        nanoCheckedNote: nanoFailedEvidenceCheck ? CHAT_NANO_CHECKED_NOT_SAVED_NOTE : null,
        cloudFallbackNote: null,
      };
    }
  }

  // (b) OFFLINE fallback when Nano is not ready
  if (!online) {
    recordLastAiCall({
      source: 'saved plan',
      model: 'offline',
      ok: true,
      attempts: 1,
      nanoTriedFirst,
      firstEngineAsked,
      nanoReady: desktopNanoReady,
      nanoPassedChecks,
      nanoDurationMs,
      nanoContextChars,
      nanoRejectionReason,
      offline: true,
      cloudReason: cloudReason ?? 'Nano not ready',
    });
    return {
      answer: notFoundFallback,
      engine: 'template',
      nanoCheckedNote: nanoFailedEvidenceCheck ? CHAT_NANO_CHECKED_NOT_SAVED_NOTE : null,
      cloudFallbackNote: null,
    };
  }

  // (c) ONLINE: ask Cloud first with the 14k context and JSON checks; if all Cloud attempts fail or are rejected, try Nano if ready, then saved text
  let cloudFailureReason: string | null = null;
  let cloudModelUsed = candidates[candidates.length - 1] ?? CLOUD_MODEL_ID;
  let cloudAttempts = 1;
  let cloudRawError: unknown = null;
  let cloudOk = false;

  try {
    const cloudOutcome = await runCloudWithRetry(
      async (modelId, tryTimeout) => {
        const model = await getHybridModel(
          {
            mode: InferenceMode.ONLY_IN_CLOUD,
            modelId,
            systemInstruction: CHAT_HYBRID_SYSTEM_INSTRUCTION,
            responseMimeType: 'application/json',
            responseSchema: CHAT_HONESTY_RESPONSE_SCHEMA,
          },
          fb.ai,
          modelId
        );
        const result = await withTimeout(
          model.generateContent(prompt),
          tryTimeout,
          `Chat Cloud (${modelId})`
        );
        const rawText = result?.response?.text?.() ?? '';
        if (!rawText.trim()) {
          throw new Error('Model returned an empty response');
        }
        return rawText;
      },
      {
        candidates,
        perTryTimeoutMs: 12_000,
        totalCapMs: 20_000,
        startedAtMs,
      }
    );

    cloudModelUsed = cloudOutcome.model;
    cloudAttempts = cloudOutcome.attempts;
    cloudRawError = cloudOutcome.lastFailureRawError;
    cloudOk = true;

    const structured = validateStructuredChatResponse(
      cloudOutcome.value,
      contextText,
      cleanQuestion,
      notFoundFallback,
      { isOnline: online, providerNames }
    );

    if (structured.verified) {
      recordLastAiCall({
        source: 'Cloud',
        model: cloudOutcome.model,
        ok: true,
        attempts: cloudOutcome.attempts,
        rawError: cloudOutcome.lastFailureRawError,
        nanoTriedFirst,
        firstEngineAsked,
        nanoReady: desktopNanoReady,
        nanoPassedChecks,
        nanoDurationMs,
        nanoContextChars,
        nanoRejectionReason,
        offline: false,
        cloudReason: cloudReason ?? 'Cloud first (online)',
      });
      return {
        answer: structured.answer,
        engine: 'cloud',
        nanoCheckedNote: null,
        cloudFallbackNote: null,
      };
    }

    cloudFailureReason = 'Cloud failed the evidence check';
  } catch (err) {
    cloudRawError = err;
    cloudFailureReason = `Cloud failed: ${sanitizeAiError(err)}`;
  }

  // Cloud failed or was rejected: fall back to Nano if ready on desktop (and not already tried)
  if (desktopNanoReady && !nanoTried) {
    const nanoHit = await attemptNanoChat(cloudFailureReason);
    if (nanoHit) {
      return {
        answer: nanoHit.answer,
        engine: 'nano',
        nanoCheckedNote: null,
        cloudFallbackNote: null,
      };
    }
  }

  const finalReason = [cloudReason, cloudFailureReason].filter(Boolean).join('; ');
  recordLastAiCall({
    source: 'saved plan',
    model: cloudModelUsed,
    ok: cloudOk,
    attempts: cloudAttempts,
    rawError: cloudRawError,
    nanoTriedFirst,
    firstEngineAsked,
    nanoReady: desktopNanoReady,
    nanoPassedChecks,
    nanoDurationMs,
    nanoContextChars,
    nanoRejectionReason,
    offline: false,
    cloudReason: finalReason || 'Cloud failed',
  });
  return {
    answer: notFoundFallback,
    engine: 'template',
    nanoCheckedNote: nanoFailedEvidenceCheck ? CHAT_NANO_CHECKED_NOT_SAVED_NOTE : null,
    cloudFallbackNote: CHAT_CLOUD_FALLBACK_NOTE,
  };
}

export async function probeNanoAvailability(options?: {
  silent?: boolean;
}): Promise<NanoStatus> {
  if (isLikelyTouchPhone()) {
    return 'not ready';
  }
  const fb = await initFirebase();
  if (!fb.ai || !fb.isFirebaseConfigured) {
    return 'not ready';
  }
  try {
    const model = await getHybridModel(
      {
        mode: InferenceMode.ONLY_ON_DEVICE,
      },
      fb.ai
    );
    await withTimeout(model.generateContent('ok'), PROBE_TIMEOUT_MS, 'Nano probe');
    if (!options?.silent) {
      recordLastAiCall({ source: 'Nano', model: NANO_MODEL_LABEL, ok: true });
    }
    return 'ready';
  } catch (err) {
    if (!options?.silent) {
      recordLastAiCall({
        source: 'Nano',
        model: NANO_MODEL_LABEL,
        ok: false,
        rawError: err,
      });
    }
    return 'not ready';
  }
}

export async function initializeNanoOnDevice(
  onProgress?: (progressValue: number) => void
): Promise<NanoStatus> {
  const fb = await initFirebase();
  if (!fb.ai || !fb.isFirebaseConfigured) {
    throw new Error("AI isn't configured");
  }
  if (isLikelyTouchPhone()) {
    return 'not ready';
  }
  try {
    const model = await getHybridModel(
      {
        mode: InferenceMode.PREFER_ON_DEVICE,
      },
      fb.ai
    );
    await model.initializeDeviceModel((progressValue) => {
      if (typeof progressValue === 'number' && Number.isFinite(progressValue)) {
        onProgress?.(progressValue);
      }
    });
    const status = await probeNanoAvailability();
    if (status === 'ready') {
      setLastFirebaseError(null);
      recordLastAiCall({ source: 'Nano', model: NANO_MODEL_LABEL, ok: true });
    }
    return status;
  } catch (err) {
    setLastFirebaseError(sanitizeAiError(err));
    recordLastAiCall({
      source: 'Nano',
      model: NANO_MODEL_LABEL,
      ok: false,
      rawError: err,
    });
    throw err;
  }
}

// Cloud-only tasks via Firebase AI Logic (InferenceMode.ONLY_IN_CLOUD)

export function classifyFirebaseError(
  err: unknown,
  appCheckState?: string
): {
  message: string;
  isAppCheck: boolean;
} {
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : String(err ?? '');
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : '';
  const combined = `${code} ${rawMessage}`.toLowerCase();

  if (
    combined.includes('appcheck') ||
    combined.includes('app-check') ||
    combined.includes('app check') ||
    combined.includes('recaptcha') ||
    combined.includes('403') ||
    combined.includes('401') ||
    combined.includes('permission_denied') ||
    combined.includes('permission-denied') ||
    combined.includes('unauthenticated')
  ) {
    return {
      message:
        appCheckState === 'skipped: no site key'
          ? 'App Check is enforced but no site key is set'
          : "Firebase AI isn't set up yet (App Check)",
      isAppCheck: true,
    };
  }

  if (
    (typeof navigator !== 'undefined' && !navigator.onLine) ||
    combined.includes('offline') ||
    combined.includes('network') ||
    combined.includes('failed to fetch') ||
    combined.includes('load failed')
  ) {
    return {
      message: 'Not connected',
      isAppCheck: false,
    };
  }

  if (
    combined.includes("isn't configured") ||
    combined.includes("isn't set up yet")
  ) {
    return {
      message: "AI isn't configured",
      isAppCheck: false,
    };
  }

  if (combined.includes('timed out')) {
    return {
      message: 'Connection timed out',
      isAppCheck: false,
    };
  }

  if (
    combined.includes('503') ||
    combined.includes('429') ||
    combined.includes('500') ||
    combined.includes('high demand') ||
    combined.includes('overloaded') ||
    combined.includes('too many requests') ||
    combined.includes('service unavailable')
  ) {
    return {
      message: 'Cloud AI is busy right now — enter details below or use your saved plan.',
      isAppCheck: false,
    };
  }

  return {
    message: rawMessage.trim() || 'Firebase AI request failed',
    isAppCheck: false,
  };
}

export interface FrontPageExtractedFields {
  flightNumber: string | null;
  arrivalAirport: string | null;
  stayingAt: string | null;
  flightDate: string | null;
  landingTime: string | null;
}

export async function extractFrontPageInputWithFirebase(
  inputText: string
): Promise<FrontPageExtractedFields> {
  const clean = inputText.trim();
  if (!clean) {
    return {
      flightNumber: null,
      arrivalAirport: null,
      stayingAt: null,
      flightDate: null,
      landingTime: null,
    };
  }

  const fb = await initFirebase();
  if (!fb.ai || !fb.isFirebaseConfigured) {
    throw new Error("AI isn't configured");
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error('Not connected');
  }

  const schema = Schema.object({
    properties: {
      flightNumber: Schema.string({ nullable: true }),
      arrivalAirport: Schema.string({ nullable: true }),
      stayingAt: Schema.string({ nullable: true }),
      flightDate: Schema.string({ nullable: true }),
      landingTime: Schema.string({ nullable: true }),
    },
  });

  const instruction = [
    'Extract travel details from the user input into JSON with ONLY these keys: flightNumber, arrivalAirport, stayingAt, flightDate, landingTime.',
    'Rules:',
    '- Ignore filler words (um, uh, like, well, actually, sorry).',
    '- If the speaker corrects themselves (for example "no, 79 not 78"), the LAST stated value wins.',
    '- stayingAt must be ONLY the hotel name or street address, never the whole sentence.',
    '- Anything not explicitly said is null. Never guess or invent.',
    '- Format flightDate as YYYY-MM-DD if stated, and landingTime as HH:MM (24-hour) if stated; otherwise null.',
  ].join('\n');

  const outcome = await runCloudWithRetry(async (modelId, tryTimeout) => {
    const model = await getHybridModel(
      {
        mode: InferenceMode.ONLY_IN_CLOUD,
        modelId,
        systemInstruction: instruction,
        responseMimeType: 'application/json',
        responseSchema: schema,
      },
      fb.ai,
      modelId
    );
    const result = await withTimeout(
      model.generateContent(clean),
      tryTimeout,
      'Front-page input extraction'
    );
    const rawResponse = result?.response?.text?.() ?? '';
    const parsed = extractJsonObject(rawResponse);
    if (!parsed) {
      throw new Error('Invalid JSON response from input extraction');
    }
    return {
      flightNumber: cleanNullableString(parsed.flightNumber),
      arrivalAirport: cleanNullableString(parsed.arrivalAirport),
      stayingAt: cleanNullableString(parsed.stayingAt),
      flightDate: cleanNullableString(parsed.flightDate),
      landingTime: cleanNullableString(parsed.landingTime),
    };
  });

  return outcome.value;
}

export async function extractTripWithFirebase(params: {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  inlineDataList?: Array<{ mimeType: string; data: string }>;
}): Promise<ExtractedBooking> {
  const fb = await initFirebase();
  if (!fb.ai || !fb.isFirebaseConfigured) {
    throw new Error("AI isn't configured");
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error('Not connected');
  }

  const attachments: Array<{ mimeType: string; data: string }> = [
    ...(params.inlineData ? [params.inlineData] : []),
    ...(params.inlineDataList ?? []),
  ];
  const isUpload = attachments.length > 0;

  const schema = Schema.object({
    properties: {
      flightNumber: Schema.string({ nullable: true }),
      flightDate: Schema.string({ nullable: true }),
      hotelName: Schema.string({ nullable: true }),
      hotelAddress: Schema.string({ nullable: true }),
      hotelPhone: Schema.string({ nullable: true }),
      lateArrivalPolicy: Schema.string({ nullable: true }),
      cancellationPolicy: Schema.string({ nullable: true }),
      receptionNote: Schema.string({ nullable: true }),
      entranceNote: Schema.string({ nullable: true }),
      rawText: Schema.string({ nullable: true }),
    },
    optionalProperties: [
      'flightDate',
      'lateArrivalPolicy',
      'cancellationPolicy',
      'receptionNote',
      'entranceNote',
      'rawText',
    ],
  });

  const instruction = isUpload
    ? attachments.length > 1
      ? 'Read the text across all attached booking documents and merge them into one trip. Return JSON with flightNumber, flightDate, hotelName, hotelPhone, hotelAddress. Give your best guess for anything partly legible. Use null only if there is nothing at all.'
      : 'Read the text in this booking. Return JSON with flightNumber, hotelName, hotelPhone, hotelAddress. Give your best guess for anything partly legible. Use null only if there is nothing at all.'
    : 'Extract only what is literally present. If a field is missing return null. Never guess.';

  const model = await getHybridModel(
    {
      mode: InferenceMode.ONLY_IN_CLOUD,
      systemInstruction: instruction,
      responseMimeType: 'application/json',
      responseSchema: schema,
    },
    fb.ai
  );

  const parts: Part[] = [];
  for (const attachment of attachments) {
    parts.push({
      inlineData: {
        mimeType: attachment.mimeType,
        data: attachment.data,
      },
    } as unknown as Part);
  }

  const cleanText = params.text?.trim() ?? '';
  parts.push({
    text: isUpload
      ? cleanText
        ? `${instruction}\n\nAdditional typed text:\n${cleanText}`
        : instruction
      : `Extract any flight and hotel details literally present in this input:\n\n${cleanText}`,
  } as unknown as Part);

  try {
    const outcome = await runCloudWithRetry(async (modelId, tryTimeout) => {
      const model = await getHybridModel(
        {
          mode: InferenceMode.ONLY_IN_CLOUD,
          modelId,
          systemInstruction: instruction,
          responseMimeType: 'application/json',
          responseSchema: schema,
        },
        fb.ai,
        modelId
      );
      const result = await withTimeout(
        model.generateContent(parts),
        tryTimeout,
        'Trip extraction'
      );
      const rawResponse = result?.response?.text?.() ?? '';
      const parsedJson = extractJsonObject(rawResponse);
      const parsed = parsedJson ?? {};

      // Second chance: run local parseInput on any text returned by the model
      const plainFallbackText =
        parsedJson === null &&
        rawResponse.trim().length > 0 &&
        !/^[\s{}[\],:"]+$/.test(rawResponse)
          ? rawResponse
          : null;

      const modelTextForLocalParse = [
        cleanNullableString(parsed.rawText),
        cleanNullableString(parsed.flightNumber),
        cleanNullableString(parsed.hotelName),
        cleanNullableString(parsed.hotelAddress),
        cleanNullableString(parsed.hotelPhone),
        plainFallbackText,
      ]
        .filter((v): v is string => Boolean(v))
        .join(' , ');

      const localFallback = parseInput(modelTextForLocalParse);

      return {
        flightNumber:
          cleanNullableString(parsed.flightNumber) ?? localFallback.flightNumber,
        flightDate: cleanNullableString(parsed.flightDate),
        hotelName: cleanNullableString(parsed.hotelName) ?? localFallback.hotelName,
        hotelAddress: cleanNullableString(parsed.hotelAddress),
        hotelPhone: cleanNullableString(parsed.hotelPhone) ?? localFallback.hotelPhone,
        lateArrivalPolicy: cleanNullableString(parsed.lateArrivalPolicy),
        cancellationPolicy: cleanNullableString(parsed.cancellationPolicy),
        receptionNote: cleanNullableString(parsed.receptionNote),
        entranceNote: cleanNullableString(parsed.entranceNote),
      };
    });
    return outcome.value;
  } catch (err) {
    console.error('Firebase extraction error:', err);
    throw new Error(classifyFirebaseError(err, fb.appCheckState).message);
  }
}

export async function transcribeAudioWithFirebase(
  audioBase64: string,
  mimeType: string
): Promise<string> {
  const fb = await initFirebase();
  if (!fb.ai || !fb.isFirebaseConfigured) {
    throw new Error("AI isn't configured");
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error('Not connected');
  }

  const parts: Part[] = [
    {
      inlineData: {
        mimeType,
        data: audioBase64,
      },
    } as unknown as Part,
    {
      text: 'Transcribe this spoken airport and hotel travel request accurately. Return only the spoken words.',
    } as unknown as Part,
  ];

  try {
    const outcome = await runCloudWithRetry(async (modelId, tryTimeout) => {
      const model = await getHybridModel(
        {
          mode: InferenceMode.ONLY_IN_CLOUD,
          modelId,
        },
        fb.ai,
        modelId
      );
      const result = await withTimeout(
        model.generateContent(parts),
        tryTimeout,
        'Voice transcription'
      );
      const transcript = (result?.response?.text?.() ?? '').trim();
      if (!transcript) {
        throw new Error('No speech heard');
      }
      return transcript;
    });
    return outcome.value;
  } catch (err) {
    console.error('Firebase transcription error:', err);
    throw new Error(classifyFirebaseError(err, fb.appCheckState).message);
  }
}

export async function lookupFlightArrivalWithFirebase(
  flightNumber: string,
  flightDate?: string | null
): Promise<FlightLookupResult> {
  const empty: FlightLookupResult = {
    found: false,
    airportIata: null,
    airportName: null,
    airportCountry: null,
    landingLocalISO: null,
  };

  const fb = await initFirebase();
  if (!fb.ai || !fb.isFirebaseConfigured) {
    return empty;
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return empty;
  }
  if (!LIVE_SEARCH_AVAILABLE) return empty;

  const cleanFlight = flightNumber.trim();
  if (!cleanFlight) return empty;

  const dateContext = flightDate?.trim() ? ` on date ${flightDate.trim()}` : '';
  const prompt = [
    `Look up the scheduled arrival airport and scheduled landing time for flight ${cleanFlight}${dateContext}.`,
    'Return ONLY a single JSON object with keys:',
    '{"found": boolean, "airportIata": string|null, "airportName": string|null, "airportCountry": string|null, "landingLocalISO": string|null}',
    'Rules:',
    '- Set airportIata, airportName, airportCountry only if confirmed in search results.',
    '- Set landingLocalISO (such as "2026-11-25T14:35") only if you verified the real scheduled landing time for that flight and date from search results; otherwise null.',
    '- Set found=true only when landingLocalISO is confirmed.',
    '- Never guess or invent an airport or landing time.',
  ].join('\n');

  try {
    const outcome = await runCloudWithRetry(async (modelId, tryTimeout) => {
      const model = await getHybridModel(
        {
          mode: InferenceMode.ONLY_IN_CLOUD,
          modelId,
        },
        fb.ai,
        modelId
      );
      return withTimeout(
        model.generateContent(prompt),
        tryTimeout,
        'Flight lookup'
      );
    });
    const result = outcome.value;
    const candidate = result?.response?.candidates?.[0];
    const chunks = candidate?.groundingMetadata?.groundingChunks ?? [];
    const parsed = extractJsonObject(result?.response?.text?.() ?? '');
    if (!parsed || chunks.length === 0) {
      recordLastAiCall({
        source: 'Cloud',
        model: outcome.model,
        ok: false,
        attempts: outcome.attempts,
        rawError:
          chunks.length === 0
            ? 'live search unavailable'
            : 'Invalid JSON from flight lookup',
      });
      return empty;
    }

    const landingLocalISO = cleanNullableString(parsed.landingLocalISO);
    const airportIata = cleanNullableString(parsed.airportIata);
    const airportName = cleanNullableString(parsed.airportName);
    const airportCountry = cleanNullableString(parsed.airportCountry);

    return {
      found: Boolean(landingLocalISO) && parsed.found === true,
      airportIata: airportIata ? airportIata.toUpperCase().slice(0, 4) : null,
      airportName,
      airportCountry,
      landingLocalISO,
    };
  } catch {
    return empty;
  }
}

function isAllowedDomainUrl(rawUrl: unknown, allowedDomains: string[]): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    const host = u.hostname.toLowerCase();
    const matched = allowedDomains.some((d) => host === d || host.endsWith(`.${d}`));
    return matched ? u.toString() : null;
  } catch {
    return null;
  }
}

export async function fetchOfficialFaresWithFirebase(
  routeKey: VerifiedRouteKey
): Promise<Record<string, Price>> {
  const fb = await initFirebase();
  if (!fb.ai || !fb.isFirebaseConfigured) {
    throw new Error("AI isn't configured");
  }
  if (!LIVE_SEARCH_AVAILABLE) return {};

  const cfg = VERIFIED_ROUTES[routeKey];
  const publicOpt = cfg.options.find((o) => o.mode === 'public');
  const taxiOpt = cfg.options.find((o) => o.mode === 'taxi');
  const rentalOpt = cfg.options.find((o) => o.mode === 'rental');
  const optionIds = [publicOpt?.id, taxiOpt?.id, rentalOpt?.id].filter(
    (v): v is string => Boolean(v)
  );
  const currency =
    routeKey === 'lhr-london' ? 'GBP' : routeKey === 'hnd-tokyo' ? 'JPY' : 'THB';
  const today = new Date().toISOString().slice(0, 10);

  const prompt = [
    `Look up current official fares for ${cfg.label} using ONLY these official operator websites: ${cfg.officialDomains.join(', ')}.`,
    `Search guidance: ${cfg.searchQueryHint}`,
    'Return ONLY a single JSON object with this shape:',
    `{"fares":[{"optionId":"${publicOpt?.id ?? ''}","min":number|null,"max":number|null,"currency":"${currency}","sourceUrl":string|null},{"optionId":"${taxiOpt?.id ?? ''}","min":number|null,"max":number|null,"currency":"${currency}","sourceUrl":string|null},{"optionId":"${rentalOpt?.id ?? ''}","min":number|null,"max":number|null,"currency":"${currency}","sourceUrl":string|null}]}`,
    'Strict rules:',
    `- Every sourceUrl MUST be a real URL from one of: ${cfg.officialDomains.join(', ')}.`,
    '- If an official fare range or ticket price is not explicitly found on one of those official operator websites, return min: null, max: null, sourceUrl: null.',
    '- Never guess or invent a fare.',
  ].join('\n');

  try {
    const outcome = await runCloudWithRetry(async (modelId, tryTimeout) => {
      const model = await getHybridModel(
        {
          mode: InferenceMode.ONLY_IN_CLOUD,
          modelId,
        },
        fb.ai,
        modelId
      );
      return withTimeout(
        model.generateContent(prompt),
        tryTimeout,
        'Official fare check'
      );
    });
    const result = outcome.value;
    const chunks =
      result?.response?.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    const groundedDomains = new Set<string>();
    const groundedDomainUrls = new Map<string, string>();
    for (const ch of chunks) {
      const web = (ch as { web?: { title?: string; uri?: string } }).web;
      const title = web?.title?.toLowerCase() ?? '';
      const uri = web?.uri ?? '';
      for (const dom of cfg.officialDomains) {
        if (title.includes(dom) || uri.toLowerCase().includes(dom)) {
          groundedDomains.add(dom);
          if (!groundedDomainUrls.has(dom)) {
            groundedDomainUrls.set(dom, `https://${dom}/`);
          }
        }
      }
    }

    const parsed = extractJsonObject(result?.response?.text?.() ?? '');
    const rawFares = Array.isArray(parsed?.fares)
      ? (parsed.fares as Array<Record<string, unknown>>)
      : [];

    const resultFares: Record<string, Price> = {};
    for (const item of rawFares) {
      const optionId = typeof item.optionId === 'string' ? item.optionId : '';
      if (!optionIds.includes(optionId)) continue;

      const min =
        typeof item.min === 'number' && Number.isFinite(item.min) ? item.min : null;
      const max =
        typeof item.max === 'number' && Number.isFinite(item.max) ? item.max : min;
      if (min === null || max === null || min <= 0 || max < min) {
        resultFares[optionId] = null;
        continue;
      }

      let verifiedUrl = isAllowedDomainUrl(item.sourceUrl, cfg.officialDomains);
      if (!verifiedUrl && groundedDomains.size > 0) {
        const firstDom = Array.from(groundedDomains)[0];
        verifiedUrl = groundedDomainUrls.get(firstDom) ?? null;
      }
      if (!verifiedUrl) {
        resultFares[optionId] = null;
        continue;
      }

      resultFares[optionId] = {
        min,
        max,
        currency:
          typeof item.currency === 'string' && item.currency.trim()
            ? item.currency.trim().toUpperCase()
            : currency,
        status: 'verified',
        source: verifiedUrl,
        verifiedOn: today,
      };
    }

    return resultFares;
  } catch (err) {
    throw new Error(classifyFirebaseError(err, fb.appCheckState).message);
  }
}

export async function checkSingleOptionPriceWithFirebase(params: {
  airportName: string | null;
  airportIata: string | null;
  hotelName: string | null;
  optionTitle: string;
  mode: string;
}): Promise<Price> {
  const fb = await initFirebase();
  if (!fb.ai || !fb.isFirebaseConfigured) {
    return null;
  }
  if (!LIVE_SEARCH_AVAILABLE) return null;
  const airportDesc = [params.airportName, params.airportIata].filter(Boolean).join(' ');
  if (!airportDesc) return null;

  const today = new Date().toISOString().slice(0, 10);
  const prompt = [
    `Look up the official operator or official airport fare for "${params.optionTitle}" (${params.mode || 'transit'}) from ${airportDesc} to ${params.hotelName || 'city center'}.`,
    'Return ONLY JSON: {"min":number|null,"max":number|null,"currency":string|null,"sourceUrl":string|null}',
    'Rules:',
    '- Only include numbers explicitly published on an official airport or transit operator site.',
    '- If no official fare can be confirmed, return all fields null. Never guess.',
  ].join('\n');

  try {
    const outcome = await runCloudWithRetry(async (modelId, tryTimeout) => {
      const model = await getHybridModel(
        {
          mode: InferenceMode.ONLY_IN_CLOUD,
          modelId,
        },
        fb.ai,
        modelId
      );
      return withTimeout(
        model.generateContent(prompt),
        tryTimeout,
        'Price lookup'
      );
    });
    const result = outcome.value;
    const chunks =
      result?.response?.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    const parsed = extractJsonObject(result?.response?.text?.() ?? '');
    if (!parsed || chunks.length === 0) {
      recordLastAiCall({
        source: 'Cloud',
        model: outcome.model,
        ok: false,
        attempts: outcome.attempts,
        rawError:
          chunks.length === 0
            ? 'live search unavailable'
            : 'Invalid JSON from price lookup',
      });
      return null;
    }

    const min =
      typeof parsed.min === 'number' && Number.isFinite(parsed.min) ? parsed.min : null;
    const max =
      typeof parsed.max === 'number' && Number.isFinite(parsed.max) ? parsed.max : min;
    const currency =
      typeof parsed.currency === 'string' ? parsed.currency.trim().toUpperCase() : '';
    const sourceUrl =
      typeof parsed.sourceUrl === 'string' ? parsed.sourceUrl.trim() : '';

    if (
      min === null ||
      max === null ||
      min <= 0 ||
      max < min ||
      currency.length < 3 ||
      !/^https?:\/\//i.test(sourceUrl)
    ) {
      recordLastAiCall({
        source: 'Cloud',
        model: outcome.model,
        ok: false,
        attempts: outcome.attempts,
        rawError: 'No verified fare fields in price lookup response',
      });
      return null;
    }

    return {
      min,
      max,
      currency,
      status: 'unverified',
      source: sourceUrl,
      verifiedOn: today,
    };
  } catch {
    return null;
  }
}

export async function translateWithFirebase(params: {
  targetLanguage: string;
  answerText: string | null;
  titles: string[];
  isOnline: boolean;
}): Promise<{ translatedAnswer: string | null; translatedTitles: string[] } | null> {
  const fb = await initFirebase();
  if (!fb.ai || !fb.isFirebaseConfigured) {
    return null;
  }

  const schema = Schema.object({
    properties: {
      translatedAnswer: Schema.string({ nullable: true }),
      translatedTitles: Schema.array({ items: Schema.string() }),
    },
  });

  const instruction = [
    `Translate only the prose in answerText and titles into ${params.targetLanguage}.`,
    'CRITICAL RULES:',
    '- Keep every __KEEP_0__, __KEEP_1__, etc. token completely unchanged and in place.',
    '- NEVER translate or alter numbers, prices, currencies, times, phone numbers, or street addresses.',
    '- Return JSON matching the schema.',
  ].join('\n');

  const payload = JSON.stringify({
    targetLanguage: params.targetLanguage,
    answerText: params.answerText,
    titles: params.titles,
  });

  if (!params.isOnline) {
    try {
      const model = await getHybridModel(
        {
          mode: InferenceMode.ONLY_ON_DEVICE,
          systemInstruction: instruction,
          responseMimeType: 'application/json',
          responseSchema: schema,
        },
        fb.ai
      );
      const result = await withTimeout(
        model.generateContent(payload),
        ON_DEVICE_TIMEOUT_MS,
        'Translation'
      );
      const parsed = extractJsonObject(result?.response?.text?.() ?? '');
      if (!parsed || !Array.isArray(parsed.translatedTitles)) {
        recordLastAiCall({
          source: 'Nano',
          model: NANO_MODEL_LABEL,
          ok: false,
          attempts: 1,
          rawError: 'Invalid JSON from translation response',
        });
        return null;
      }
      setLastFirebaseError(null);
      recordLastAiCall({
        source: 'Nano',
        model: NANO_MODEL_LABEL,
        ok: true,
        attempts: 1,
      });
      return {
        translatedAnswer:
          typeof parsed.translatedAnswer === 'string' ? parsed.translatedAnswer : null,
        translatedTitles: parsed.translatedTitles.map((t) =>
          typeof t === 'string' ? t : ''
        ),
      };
    } catch (err) {
      setLastFirebaseError(sanitizeAiError(err));
      recordLastAiCall({
        source: 'Nano',
        model: NANO_MODEL_LABEL,
        ok: false,
        attempts: 1,
        rawError: err,
      });
      return null;
    }
  }

  try {
    const outcome = await runCloudWithRetry(async (modelId, tryTimeout) => {
      const model = await getHybridModel(
        {
          mode: InferenceMode.ONLY_IN_CLOUD,
          modelId,
          systemInstruction: instruction,
          responseMimeType: 'application/json',
          responseSchema: schema,
        },
        fb.ai,
        modelId
      );
      return withTimeout(model.generateContent(payload), tryTimeout, 'Translation');
    });
    const parsed = extractJsonObject(outcome.value?.response?.text?.() ?? '');
    if (!parsed || !Array.isArray(parsed.translatedTitles)) {
      recordLastAiCall({
        source: 'Cloud',
        model: outcome.model,
        ok: false,
        attempts: outcome.attempts,
        rawError: 'Invalid JSON from translation response',
      });
      return null;
    }
    return {
      translatedAnswer:
        typeof parsed.translatedAnswer === 'string' ? parsed.translatedAnswer : null,
      translatedTitles: parsed.translatedTitles.map((t) =>
        typeof t === 'string' ? t : ''
      ),
    };
  } catch {
    return null;
  }
}

export async function testCloudModelChain(options?: {
  onAttempt?: (event: CloudAttemptEvent) => void;
}): Promise<{
  ok: boolean;
  model: string | null;
  text: string | null;
  grounded: boolean;
  groundingChunksCount: number;
  attempts: number;
  rawError: string | null;
}> {
  const fb = await initFirebase();
  if (!fb.ai || !fb.isFirebaseConfigured) {
    const msg = "AI isn't configured";
    recordLastAiCall({
      source: 'Cloud',
      model: BUNDLE_PRIMARY_MODEL,
      ok: false,
      attempts: 1,
      rawError: msg,
    });
    return {
      ok: false,
      model: null,
      text: null,
      grounded: false,
      groundingChunksCount: 0,
      attempts: 0,
      rawError: msg,
    };
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    const msg = 'Not connected';
    recordLastAiCall({
      source: 'Cloud',
      model: BUNDLE_PRIMARY_MODEL,
      ok: false,
      attempts: 1,
      rawError: msg,
    });
    return {
      ok: false,
      model: null,
      text: null,
      grounded: false,
      groundingChunksCount: 0,
      attempts: 0,
      rawError: msg,
    };
  }

  let trackedAttempts = 0;

  try {
    const outcome = await runCloudWithRetry(
      async (modelId, tryTimeout) => {
        const model = await getHybridModel(
          {
            mode: InferenceMode.ONLY_IN_CLOUD,
            modelId,
          },
          fb.ai,
          modelId
        );
        const result = await withTimeout(
          model.generateContent('Reply with OK'),
          tryTimeout,
          `Cloud test (${modelId})`
        );
        const text = (result?.response?.text?.() ?? '').trim();
        if (!text) {
          throw new Error('Model returned an empty response');
        }
        return text;
      },
      {
        perTryTimeoutMs: CLOUD_TEST_TIMEOUT_MS,
        totalCapMs: null,
        onAttempt: (event) => {
          trackedAttempts = Math.max(trackedAttempts, event.overallAttempt);
          options?.onAttempt?.(event);
        },
        formatPassDetail: () => 'plain call ok',
      }
    );

    return {
      ok: true,
      model: outcome.model,
      text: outcome.value,
      grounded: false,
      groundingChunksCount: 0,
      attempts: outcome.attempts,
      rawError: null,
    };
  } catch (err) {
    const raw = sanitizeAiError(err);
    return {
      ok: false,
      model: null,
      text: null,
      grounded: false,
      groundingChunksCount: 0,
      attempts: Math.max(1, trackedAttempts),
      rawError: raw,
    };
  }
}

export type BundleModelInvoker = (params: {
  modelId: string;
  grounded: boolean;
  prompt: string;
  timeoutMs?: number;
}) => Promise<{
  text: string;
  sources: BundleSource[];
}>;

const BUNDLE_PRIMARY_MODEL = CLOUD_MODEL_CHAIN[0];
const BUNDLE_RETRY_MODEL = CLOUD_MODEL_CHAIN[1];

function toNum(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;
}

function parseRawFareInputs(raw: unknown, defaultDuration = 40, forceRange = false): RawFareInputs | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const base = toNum(obj.base, 0);
  const perMile = toNum(obj.perMile, 0);
  const perMinute = toNum(obj.perMinute, 0);
  const fees = toNum(obj.fees, 0);
  const distanceMiles = toNum(obj.distanceMiles, 0);
  const durationMin = toNum(obj.durationMin, defaultDuration);
  const nightMultiplier =
    typeof obj.nightMultiplier === 'number' && Number.isFinite(obj.nightMultiplier) && obj.nightMultiplier >= 1
      ? obj.nightMultiplier
      : 1;

  if (base <= 0 && perMile <= 0 && perMinute <= 0 && fees <= 0) {
    return null;
  }

  return {
    base,
    perMile,
    perMinute,
    fees,
    nightMultiplier,
    distanceMiles,
    durationMin,
    ...(forceRange ? { isRangeApp: true } : {}),
  };
}

function normalizeTransitSubmode(raw: unknown, fallback: TransitSubmode): TransitSubmode {
  if (typeof raw !== 'string') return fallback;
  const val = raw.toLowerCase().trim().replace(/[\s-]+/g, '_');
  const allowed: TransitSubmode[] = [
    'underground',
    'overground',
    'elizabeth_line',
    'bus',
    'rail',
    'walking',
    'black_cab',
    'uber',
    'bolt',
    'minicab',
    'rental',
  ];
  return (allowed as string[]).includes(val) ? (val as TransitSubmode) : fallback;
}

function isSuspiciousOrUnverifiedProvider(item: Record<string, unknown>): boolean {
  if (item.verified === false) return true;
  const text = `${String(item.title ?? '')} ${String(item.providerName ?? '')}`.toLowerCase();
  return /\b(unverified|unlicensed|tout|scam|suspicious|unofficial|pirate)\b/.test(text);
}

function parseTipsArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    .map((t) => t.trim())
    .slice(0, 6);
}

function buildSanitizedBundlePrompt(
  plan: TripPlan,
  seedFallback: TripBundle,
  missingOnlyHint?: string,
  useSearch: boolean = false
): string {
  const airport = [plan.airport.name, plan.airport.iata, plan.airport.country].filter(Boolean).join(', ') || 'Destination airport';
  const hotel = [plan.hotel.name, plan.hotel.address].filter(Boolean).join(' — ') || 'Destination hotel';
  const flight = plan.flight.number || 'Not specified';
  const landing = plan.flight.landingLocalISO || 'Not specified';

  const searchInstructions = useSearch
    ? [
        'Use Google Search MULTIPLE times as needed to gather current, location-specific facts for THIS exact flight, airport, and hotel:',
        '1. Hotel details: exact street address, airport shuttle availability, late check-in / 24-hour reception policy.',
        '2. Flight terminal & arrivals baggage/transit layout (do NOT assume a specific terminal unless confirmed by search for this flight/date).',
        '3. Local licensed minicab companies + Trustpilot / licensing verification, official airport taxi ranks, and ride-hailing bays.',
        '4. Fare terms: fixed vs metered rates, airport pickup/drop-off fees, tolls, and late-night surcharges.',
        '5. Distance, travel duration, and typical fareInputs for this exact route and landing time.',
        '6. Practical arrival tips and country-specific transport rules (payment cards, cashless buses, driving permits).',
        '- For EVERY option in publicOptions, cabOptions, and rentalOptions, include 3 to 6 short practical items in "tips" covering: how to pay or get a ticket, which exit or sign to follow, night and kids/luggage advice, and what to do if a machine is broken. Say "check at the station" when unsure.',
        '- Do NOT state train or bus frequencies, platforms, or ticket rules unless confirmed from search results; otherwise write "check the departure board" or "ask staff".',
      ]
    : [
        'You have no web access. Give typical-rate ranges only and label every price and time as an estimate.',
      ];

  const lines = [
    'Return ONLY compact JSON for THIS exact airport-to-hotel route and area. Never calculate final prices — return raw fareInputs only.',
    ...searchInstructions,
    '- Never invent or assume a landing terminal unless flight lookup confirmed it; use conditional phrasing if a route depends on a terminal.',
    '- Include up to 10 best verified options per category (publicOptions, cabOptions, rentalOptions). Include ALL major verified airport rental companies (up to 10).',
    '- Auto-fill hotelAddress if known, and fill flightNumber / airportIata / airportName / airportCountry / landingLocalISO if any were missing.',
    `Flight: ${flight}`,
    `Route: ${airport} -> ${hotel}`,
    `Local arrival time: ${landing}`,
    `Default currency: ${seedFallback.currency}`,
    missingOnlyHint ? `Missing pieces to fill in: ${missingOnlyHint}` : '',
    'JSON format:',
    '{',
    '  "currency": "GBP",',
    '  "flightNumber": string|null,',
    '  "airportIata": string|null,',
    '  "airportName": string|null,',
    '  "airportCountry": string|null,',
    '  "landingLocalISO": string|null,',
    '  "hotelAddress": string|null,',
    '  "routeLabel": string,',
    '  "hotelAreaNote": string,',
    '  "checkInNote": string,',
    '  "nightSafetyNote": string,',
    '  "publicOptions": [{',
    '    "title": string,',
    '    "transitSubmode": "elizabeth_line"|"underground"|"overground"|"bus"|"rail"|"walking",',
    '    "isWalking": boolean,',
    '    "steps": [string],',
    '    "durationMin": {"min": number, "max": number},',
    '    "transfers": number,',
    '    "walkMinutes": number,',
    '    "recommended": boolean,',
    '    "recommendedReason": string,',
    '    "verified": true,',
    '    "verifiedBadge": "TfL Licensed"|"Verified"|null,',
    '    "sourceUrl": string|null,',
    '    "nightSafe": boolean,',
    '    "directions": string,',
    '    "tips": [string],',
    '    "fareInputs": {"base": number, "perMile": number, "perMinute": number, "fees": number, "nightMultiplier": number, "distanceMiles": number, "durationMin": number}',
    '  }],',
    '  "cabOptions": [{',
    '    "title": string,',
    '    "providerName": string,',
    '    "transitSubmode": "black_cab"|"uber"|"bolt"|"minicab",',
    '    "steps": [string],',
    '    "durationMin": {"min": number, "max": number},',
    '    "verified": true,',
    '    "sourceUrl": string|null,',
    '    "nightSafe": boolean,',
    '    "scamWarning": string,',
    '    "tips": [string],',
    '    "fareInputs": {"base": number, "perMile": number, "perMinute": number, "fees": number, "nightMultiplier": number, "distanceMiles": number, "durationMin": number}',
    '  }],',
    '  "rentalOptions": [{',
    '    "title": string,',
    '    "providerName": string,',
    '    "dropOffLocation": string,',
    '    "insuranceIncluded": boolean,',
    '    "hiddenFees": [string],',
    '    "verified": true,',
    '    "sourceUrl": string|null,',
    '    "durationMin": {"min": number, "max": number},',
    '    "tips": [string],',
    '    "fareInputs": {"base": number, "perMile": number, "perMinute": number, "fees": number, "nightMultiplier": number, "distanceMiles": number, "durationMin": number}',
    '  }]',
    '}',
  ];
  return lines.filter(Boolean).join('\n');
}

function hydrateBundleFromModelJson(
  parsed: Record<string, unknown>,
  plan: TripPlan,
  seedFallback: TripBundle,
  basis: EstimateBasis,
  sources: BundleSource[]
): {
  bundle: TripBundle;
  hasMissingEstimates: boolean;
  resolvedMeta?: {
    flightNumber: string | null;
    hotelAddress: string | null;
    airportIata: string | null;
    airportName: string | null;
    airportCountry: string | null;
    landingLocalISO: string | null;
  };
} {
  const isNight = isLateNightIso(plan.flight.landingLocalISO);
  const currency =
    typeof parsed.currency === 'string' && parsed.currency.trim().length === 3
      ? parsed.currency.trim().toUpperCase()
      : seedFallback.currency;
  const symbol = getCurrencySymbol(currency);
  const today = new Date().toISOString().slice(0, 10);
  const effectiveGrounded = basis === 'grounded' && sources.length > 0;
  const primarySourceUrl = effectiveGrounded ? (sources[0]?.url ?? null) : null;
  const airportText = `${plan.airport.iata ?? ''} ${plan.airport.name ?? ''} ${String(parsed.airportIata ?? '')} ${String(parsed.airportName ?? '')}`.toLowerCase();
  const isLondonRoute =
    airportText.includes('lhr') ||
    airportText.includes('heathrow') ||
    airportText.includes('london');

  const resolveOptionSource = (item: Record<string, unknown>): string | null => {
    if (!effectiveGrounded) return null;
    const rawUrl = cleanNullableString(item.sourceUrl);
    if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
      return rawUrl;
    }
    return primarySourceUrl;
  };

  const isTflPublicService = (
    submode: TransitSubmode,
    title: string,
    directions: string | null
  ): boolean => {
    if (!isLondonRoute) return false;
    if (
      submode !== 'underground' &&
      submode !== 'overground' &&
      submode !== 'elizabeth_line' &&
      submode !== 'bus'
    ) {
      return false;
    }
    const text = `${title} ${directions ?? ''}`.toLowerCase();
    if (
      /\b(shuttle|hotel hoppa|national express|heathrow express|coach)\b/.test(text)
    ) {
      return false;
    }
    return true;
  };

  const parseDuration = (raw: unknown, fallback = { min: 30, max: 50 }) => {
    if (!raw || typeof raw !== 'object') return fallback;
    const obj = raw as Record<string, unknown>;
    const min = typeof obj.min === 'number' && Number.isFinite(obj.min) && obj.min >= 3 ? Math.round(obj.min) : fallback.min;
    const max = typeof obj.max === 'number' && Number.isFinite(obj.max) && obj.max >= min ? Math.round(obj.max) : Math.max(min, fallback.max);
    return { min, max: Math.min(360, max) };
  };

  let missingCount = 0;

  const rawPublic = Array.isArray(parsed.publicOptions) ? parsed.publicOptions : [];
  const hydratedPublic: RouteOption[] = rawPublic
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object') && !isSuspiciousOrUnverifiedProvider(item as Record<string, unknown>))
    .slice(0, 10)
    .map((item, idx) => {
      const submode = normalizeTransitSubmode(item.transitSubmode, 'rail');
      const isWalking = Boolean(item.isWalking) || submode === 'walking';
      const dur = parseDuration(item.durationMin, isWalking ? { min: 8, max: 12 } : { min: 30, max: 50 });
      const fareInputs = parseRawFareInputs(item.fareInputs, dur.min, false);
      const optSourceUrl = resolveOptionSource(item);
      let price: Price = null;
      if (isWalking) {
        price = {
          min: 0,
          max: 0,
          currency,
          status: effectiveGrounded ? 'verified' : 'unverified',
          ...(optSourceUrl ? { source: optSourceUrl } : {}),
          verifiedOn: today,
          basis,
          note: 'Free walkway',
        };
      } else if (fareInputs) {
        price = calculateFareFromInputs(fareInputs, {
          currency,
          isNight,
          basis,
          source: optSourceUrl ?? undefined,
          verifiedOn: today,
          note: effectiveGrounded ? 'Grounded route inputs' : 'Based on typical rates.',
        });
      } else {
        missingCount += 1;
      }

      const steps = Array.isArray(item.steps)
        ? item.steps.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : [];
      const title =
        typeof item.title === 'string' && item.title.trim()
          ? item.title.trim()
          : `Public transit ${idx + 1}`;
      const directions = cleanNullableString(item.directions) ?? (steps[0] || null);
      const verifiedBadge =
        !isWalking && isTflPublicService(submode, title, directions)
          ? 'TfL Licensed'
          : optSourceUrl
            ? 'Verified'
            : null;

      return {
        id: `bundle-pub-${idx}-${submode}`,
        mode: 'public',
        transitSubmode: submode,
        isWalking,
        title,
        steps:
          steps.length > 0
            ? steps
            : [directions ?? 'Follow terminal transit signs toward your hotel.'],
        stops: [plan.airport.name || plan.airport.iata || 'Airport', plan.hotel.name || 'Hotel'],
        durationMin: dur,
        price,
        transfers: typeof item.transfers === 'number' && Number.isFinite(item.transfers) ? item.transfers : 0,
        walkMinutes: typeof item.walkMinutes === 'number' && Number.isFinite(item.walkMinutes) ? item.walkMinutes : 6,
        hiddenFees: null,
        insuranceIncluded: null,
        scamWarning: null,
        backup: ['Use the official airport taxi rank if rail or bus service has paused.'],
        recommended: Boolean(item.recommended),
        recommendedReason: cleanNullableString(item.recommendedReason),
        verified: true,
        verifiedBadge,
        sourceUrl: optSourceUrl,
        estimateBasis: basis,
        estimateNote: effectiveGrounded ? undefined : 'Based on typical rates.',
        nightSafe: typeof item.nightSafe === 'boolean' ? item.nightSafe : !isNight,
        directions,
        tips: parseTipsArray(item.tips),
        rawFareInputs: fareInputs,
      };
    });

  const rawCabs = Array.isArray(parsed.cabOptions) ? parsed.cabOptions : [];
  const hydratedCabs: RouteOption[] = rawCabs
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object') && !isSuspiciousOrUnverifiedProvider(item as Record<string, unknown>))
    .slice(0, 10)
    .map((item, idx) => {
      const submode = normalizeTransitSubmode(item.transitSubmode, 'minicab');
      const dur = parseDuration(item.durationMin, { min: 35, max: 60 });
      const fareInputs = parseRawFareInputs(item.fareInputs, dur.min, true);
      const optSourceUrl = resolveOptionSource(item);
      const price = fareInputs
        ? calculateFareFromInputs(fareInputs, {
            currency,
            isNight,
            isRangeApp: true,
            basis,
            source: optSourceUrl ?? undefined,
            verifiedOn: today,
            note: effectiveGrounded ? 'Grounded route inputs' : 'Based on typical rates.',
          })
        : null;
      if (!price) missingCount += 1;

      const steps = Array.isArray(item.steps)
        ? item.steps.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : [];

      return {
        id: `bundle-cab-${idx}-${submode}`,
        mode: 'taxi',
        transitSubmode: submode,
        providerName: cleanNullableString(item.providerName) ?? cleanNullableString(item.title) ?? 'Licensed Cab',
        title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : `Cab option ${idx + 1}`,
        steps: steps.length > 0 ? steps : ['Board from the signed airport rank or ride-app pickup bay.'],
        stops: ['Airport Pickup', plan.hotel.name || 'Hotel'],
        durationMin: dur,
        price,
        transfers: 0,
        walkMinutes: 3,
        hiddenFees: ['Airport pickup fee or demand pricing may apply'],
        insuranceIncluded: null,
        scamWarning:
          cleanNullableString(item.scamWarning) ??
          'Only board at signed official ranks or verified ride-app pickup bays.',
        backup: ['Use the staffed official taxi rank outside Arrivals.'],
        verified: true,
        verifiedBadge: optSourceUrl ? 'Verified' : null,
        sourceUrl: optSourceUrl,
        estimateBasis: basis,
        estimateNote: effectiveGrounded ? undefined : 'Based on typical rates.',
        nightSafe: typeof item.nightSafe === 'boolean' ? item.nightSafe : true,
        tips: parseTipsArray(item.tips),
        rawFareInputs: fareInputs,
      };
    });

  const rawRentals = Array.isArray(parsed.rentalOptions) ? parsed.rentalOptions : [];
  const hydratedRentals: RouteOption[] = rawRentals
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object') && !isSuspiciousOrUnverifiedProvider(item as Record<string, unknown>))
    .slice(0, 10)
    .map((item, idx) => {
      const dur = parseDuration(item.durationMin, { min: 40, max: 65 });
      const fareInputs = parseRawFareInputs(item.fareInputs, dur.min, false);
      const optSourceUrl = resolveOptionSource(item);
      const price = fareInputs
        ? calculateFareFromInputs(fareInputs, {
            currency,
            isNight: false,
            basis,
            source: optSourceUrl ?? undefined,
            verifiedOn: today,
            note: effectiveGrounded ? 'Grounded estimate' : 'Based on typical rates.',
          })
        : null;
      if (!price) missingCount += 1;

      const hiddenFees = Array.isArray(item.hiddenFees)
        ? item.hiddenFees.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
        : null;

      return {
        id: `bundle-rental-${idx}`,
        mode: 'rental',
        transitSubmode: 'rental',
        providerName: cleanNullableString(item.providerName) ?? cleanNullableString(item.title) ?? 'Airport Rental',
        dropOffLocation: cleanNullableString(item.dropOffLocation) ?? `${plan.airport.iata || 'Airport'} / City branch`,
        title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : `Car Rental ${idx + 1}`,
        steps: ['Follow Car Rental shuttle signs in Arrivals to the pickup desk.'],
        stops: ['Airport Rental Desk', plan.hotel.name || 'Hotel'],
        durationMin: dur,
        price,
        transfers: 1,
        walkMinutes: 8,
        hiddenFees: hiddenFees && hiddenFees.length > 0 ? hiddenFees : null,
        insuranceIncluded: typeof item.insuranceIncluded === 'boolean' ? item.insuranceIncluded : false,
        scamWarning: 'Check fuel policy, excess deposit, and local parking fees before driving.',
        backup: ['Use rail or licensed taxi if hotel lacks parking.'],
        verified: true,
        verifiedBadge: optSourceUrl ? 'Verified' : null,
        sourceUrl: optSourceUrl,
        estimateBasis: basis,
        estimateNote: effectiveGrounded ? undefined : 'Based on typical rates.',
        tips: parseTipsArray(item.tips),
        rawFareInputs: fareInputs,
      };
    });

  // Seed data is emergency fallback ONLY when live check returned empty for both Public & Cabs
  const seedPublic = seedFallback.options.filter((o) => o.mode === 'public');
  const seedCabs = seedFallback.options.filter((o) => o.mode === 'taxi');
  const seedRentals = seedFallback.options.filter((o) => o.mode === 'rental');

  const finalPublic = (hydratedPublic.length > 0 ? hydratedPublic : seedPublic).slice(0, 10);
  const finalCabs = (hydratedCabs.length > 0 ? hydratedCabs : seedCabs).slice(0, 10);
  const finalRentals = (hydratedRentals.length > 0 ? hydratedRentals : seedRentals).slice(0, 10);

  const sampleCabPrice = finalCabs[0]?.price;
  const estimateNotice = !SEARCH_ENABLED
    ? 'Estimates from typical rates. Live search is switched off in this demo.'
    : effectiveGrounded && hydratedPublic.length > 0 && hydratedCabs.length > 0
      ? null
      : sampleCabPrice
        ? `Using typical rates for this route — Estimated ${symbol}${sampleCabPrice.min}–${symbol}${sampleCabPrice.max}`
        : seedFallback.estimateNotice;

  const nowIso = new Date().toISOString();
  return {
    hasMissingEstimates:
      hydratedPublic.length === 0 && hydratedCabs.length === 0,
    resolvedMeta: {
      flightNumber: cleanNullableString(parsed.flightNumber)?.toUpperCase().replace(/\s+/g, '') ?? null,
      hotelAddress: cleanNullableString(parsed.hotelAddress) ?? null,
      airportIata: cleanNullableString(parsed.airportIata)?.toUpperCase().slice(0, 4) ?? null,
      airportName: cleanNullableString(parsed.airportName) ?? null,
      airportCountry: cleanNullableString(parsed.airportCountry) ?? null,
      landingLocalISO: cleanNullableString(parsed.landingLocalISO) ?? null,
    },
    bundle: {
      tripId: plan.id,
      createdAt: plan.createdAt || nowIso,
      lastUpdated: nowIso,
      expiresAt: plan.expiresAt,
      currency,
      routeLabel: cleanNullableString(parsed.routeLabel) ?? seedFallback.routeLabel,
      hotelAreaNote: cleanNullableString(parsed.hotelAreaNote) ?? seedFallback.hotelAreaNote,
      checkInNote: cleanNullableString(parsed.checkInNote) ?? seedFallback.checkInNote,
      nightSafetyNote: cleanNullableString(parsed.nightSafetyNote) ?? seedFallback.nightSafetyNote,
      estimateNotice,
      generationMode: effectiveGrounded ? 'grounded' : 'typical_rates',
      sources: effectiveGrounded ? sources : [],
      options: [...finalPublic, ...finalCabs, ...finalRentals],
      isSample: plan.isSample,
    },
  };
}

/**
 * Trip Bundle builder (max 2 calls, 70s total cap):
 * - Call 1: gemini-3.5-flash-lite with googleSearch (when SEARCH_ENABLED), max 40s.
 * - On 429/quota/billing or non-fatal failure/missing estimates: straight to Call 2 (no wait/retry on Call 1).
 * - Call 2: gemini-3.6-flash WITHOUT search, asking for typical-rate ranges within remaining 70s cap.
 * - Falls back smoothly to dated seed tariffs if Call 2 fails.
 */
function formatTripAttemptOutcome(err: unknown): string {
  if (classifyCloudRetryAction(err) === 'timeout') {
    return 'timeout';
  }
  const status = extractHttpStatus(err);
  const sanitized = sanitizeAiError(err);
  if (status !== null && !sanitized.includes(String(status))) {
    return `HTTP ${status}: ${sanitized}`;
  }
  return sanitized;
}

export async function generateTripBundleWithFirebase(
  plan: TripPlan,
  options?: {
    onStatusChange?: (status: string) => void;
    invokeModelOverride?: BundleModelInvoker;
  }
): Promise<{
  bundle: TripBundle;
  cloudCallsUsed: number;
  usedSilentRetry: boolean;
  resolvedMeta?: {
    flightNumber: string | null;
    hotelAddress: string | null;
    airportIata: string | null;
    airportName: string | null;
    airportCountry: string | null;
    landingLocalISO: string | null;
  };
}> {
  const seedFallback = buildSeedBundleForPlan(
    plan,
    'seed_tariff',
    SEARCH_ENABLED
      ? undefined
      : 'Estimates from typical rates. Live search is switched off in this demo.'
  );
  const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine;

  if (!isOnline && !options?.invokeModelOverride) {
    return {
      bundle: seedFallback,
      cloudCallsUsed: 0,
      usedSilentRetry: false,
    };
  }

  let cloudCallsUsed = 0;
  let usedSilentRetry = false;
  const tripStartedAtMs = Date.now();
  const tripDeadlineMs = tripStartedAtMs + BUNDLE_TOTAL_CAP_MS;
  const tripAttempts: TripCallAttemptRecord[] = [];

  const defaultInvoker: BundleModelInvoker = async ({
    modelId,
    grounded,
    prompt,
    timeoutMs,
  }) => {
    const fb = await initFirebase();
    if (!fb.ai || !fb.isFirebaseConfigured) {
      throw new Error("AI isn't configured");
    }
    const useGoogleSearch = Boolean(grounded && SEARCH_ENABLED);
    const model = await getHybridModel(
      {
        mode: InferenceMode.ONLY_IN_CLOUD,
        modelId,
        ...(useGoogleSearch ? { tools: [{ googleSearch: {} }] } : {}),
      },
      fb.ai,
      modelId
    );
    const result = await withTimeout(
      model.generateContent(prompt),
      timeoutMs ?? (grounded ? BUNDLE_PRIMARY_TIMEOUT_MS : CLOUD_TIMEOUT_MS),
      'Trip bundle lookup'
    );
    const chunks =
      result?.response?.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    const seenUrls = new Set<string>();
    const sources: BundleSource[] = [];
    for (const ch of chunks) {
      const web = (ch as { web?: { title?: string; uri?: string } }).web;
      const uri = web?.uri?.trim();
      if (uri && /^https?:\/\//i.test(uri) && !seenUrls.has(uri)) {
        seenUrls.add(uri);
        sources.push({
          title: web?.title?.trim() || 'Verified transport source',
          url: uri,
        });
      }
    }
    return {
      text: result?.response?.text?.() ?? '',
      sources,
    };
  };

  const invoker = options?.invokeModelOverride ?? defaultInvoker;

  // Call 1: Primary call (gemini-3.5-flash-lite + googleSearch when SEARCH_ENABLED, max 40s)
  options?.onStatusChange?.('Gathering your trip info...');
  let primaryParsed: Record<string, unknown> | null = null;
  let primarySources: BundleSource[] = [];
  let primaryHadMissing = false;
  let primaryFatal = false;

  const call1UseSearch = SEARCH_ENABLED;
  const call1TimeoutMs = Math.min(
    BUNDLE_PRIMARY_TIMEOUT_MS,
    Math.max(1, tripDeadlineMs - Date.now())
  );
  const call1Start = Date.now();

  try {
    cloudCallsUsed += 1;
    const primaryRes = await invoker({
      modelId: BUNDLE_PRIMARY_MODEL,
      grounded: call1UseSearch,
      prompt: buildSanitizedBundlePrompt(plan, seedFallback, undefined, call1UseSearch),
      timeoutMs: call1TimeoutMs,
    });
    const call1Ms = Date.now() - call1Start;
    const call1Chars = primaryRes.text.length;
    primarySources = call1UseSearch ? primaryRes.sources : [];
    const isCall1Grounded = call1UseSearch && primarySources.length > 0;
    primaryParsed = extractJsonObject(primaryRes.text);
    if (primaryParsed) {
      const hydrated = hydrateBundleFromModelJson(
        primaryParsed,
        plan,
        seedFallback,
        isCall1Grounded ? 'grounded' : 'typical_rates',
        primarySources
      );
      if (!hydrated.hasMissingEstimates) {
        tripAttempts.push({
          attempt: 1,
          model: BUNDLE_PRIMARY_MODEL,
          ms: call1Ms,
          outcome: 'success',
          answerChars: call1Chars,
        });
        recordLastTripCall({
          model: BUNDLE_PRIMARY_MODEL,
          grounded: isCall1Grounded,
          sourcesCount: primarySources.length,
          ms: call1Ms,
          attempts: tripAttempts,
        });
        recordLastAiCall({
          source: 'Cloud',
          model: BUNDLE_PRIMARY_MODEL,
          ok: true,
          attempts: 1,
        });
        return {
          bundle: hydrated.bundle,
          cloudCallsUsed,
          usedSilentRetry: false,
          resolvedMeta: hydrated.resolvedMeta,
        };
      }
      primaryHadMissing = true;
      tripAttempts.push({
        attempt: 1,
        model: BUNDLE_PRIMARY_MODEL,
        ms: call1Ms,
        outcome: 'Missing route estimates',
        answerChars: call1Chars,
      });
      recordLastTripCall({
        model: BUNDLE_PRIMARY_MODEL,
        grounded: isCall1Grounded,
        sourcesCount: primarySources.length,
        ms: call1Ms,
        rawError: 'Missing route estimates',
        attempts: tripAttempts,
      });
    } else {
      tripAttempts.push({
        attempt: 1,
        model: BUNDLE_PRIMARY_MODEL,
        ms: call1Ms,
        outcome: 'Invalid JSON response',
        answerChars: call1Chars,
      });
      recordLastTripCall({
        model: BUNDLE_PRIMARY_MODEL,
        grounded: isCall1Grounded,
        sourcesCount: primarySources.length,
        ms: call1Ms,
        rawError: 'Invalid JSON response',
        attempts: tripAttempts,
      });
    }
  } catch (err) {
    const call1Ms = Date.now() - call1Start;
    const action = classifyCloudRetryAction(err);
    const rawMsg = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase();
    const isQuotaOrBilling =
      extractHttpStatus(err) === 429 ||
      rawMsg.includes('429') ||
      rawMsg.includes('quota') ||
      rawMsg.includes('billing') ||
      rawMsg.includes('resource_exhausted') ||
      rawMsg.includes('resource exhausted') ||
      rawMsg.includes('rate limit') ||
      rawMsg.includes('too many requests');

    tripAttempts.push({
      attempt: 1,
      model: BUNDLE_PRIMARY_MODEL,
      ms: call1Ms,
      outcome: formatTripAttemptOutcome(err),
      answerChars: 0,
    });
    recordLastTripCall({
      model: BUNDLE_PRIMARY_MODEL,
      grounded: false,
      sourcesCount: 0,
      ms: call1Ms,
      rawError: err,
      attempts: tripAttempts,
    });
    recordLastAiCall({
      source: 'Cloud',
      model: BUNDLE_PRIMARY_MODEL,
      ok: false,
      attempts: 1,
      rawError: err,
    });

    if (action === 'fatal' && !isQuotaOrBilling) {
      primaryFatal = true;
    }
  }

  // Call 2 (max 1 silent ungrounded retry on gemini-3.6-flash) within remaining 70s cap
  const call2RemainingMs = tripDeadlineMs - Date.now();
  if ((!primaryFatal || !SEARCH_ENABLED) && call2RemainingMs > 500) {
    usedSilentRetry = true;
    options?.onStatusChange?.('Getting live estimate...');
    const call2Start = Date.now();
    try {
      cloudCallsUsed += 1;
      const missingHint = primaryHadMissing
        ? 'Missing fareInputs for one or more routes'
        : 'All public transit, Mini Cabs / Cabs, and rental fareInputs for this route';
      const retryRes = await invoker({
        modelId: BUNDLE_RETRY_MODEL,
        grounded: false,
        prompt: buildSanitizedBundlePrompt(plan, seedFallback, missingHint, false),
        timeoutMs: call2RemainingMs,
      });
      const call2Ms = Date.now() - call2Start;
      const call2Chars = retryRes.text.length;
      const retryParsed = extractJsonObject(retryRes.text);
      if (retryParsed) {
        const merged = primaryParsed ? { ...primaryParsed, ...retryParsed } : retryParsed;
        const hydratedRetry = hydrateBundleFromModelJson(
          merged,
          plan,
          seedFallback,
          'typical_rates',
          []
        );
        tripAttempts.push({
          attempt: 2,
          model: BUNDLE_RETRY_MODEL,
          ms: call2Ms,
          outcome: 'success',
          answerChars: call2Chars,
        });
        recordLastTripCall({
          model: BUNDLE_RETRY_MODEL,
          grounded: false,
          sourcesCount: 0,
          ms: call2Ms,
          attempts: tripAttempts,
        });
        recordLastAiCall({
          source: 'Cloud',
          model: BUNDLE_RETRY_MODEL,
          ok: true,
          attempts: 2,
        });
        return {
          bundle: hydratedRetry.bundle,
          cloudCallsUsed,
          usedSilentRetry,
          resolvedMeta: hydratedRetry.resolvedMeta,
        };
      }
      tripAttempts.push({
        attempt: 2,
        model: BUNDLE_RETRY_MODEL,
        ms: call2Ms,
        outcome: 'Invalid JSON response',
        answerChars: call2Chars,
      });
      recordLastTripCall({
        model: BUNDLE_RETRY_MODEL,
        grounded: false,
        sourcesCount: 0,
        ms: call2Ms,
        rawError: 'Invalid JSON response',
        attempts: tripAttempts,
      });
    } catch (err) {
      const call2Ms = Date.now() - call2Start;
      tripAttempts.push({
        attempt: 2,
        model: BUNDLE_RETRY_MODEL,
        ms: call2Ms,
        outcome: formatTripAttemptOutcome(err),
        answerChars: 0,
      });
      recordLastTripCall({
        model: BUNDLE_RETRY_MODEL,
        grounded: false,
        sourcesCount: 0,
        ms: call2Ms,
        rawError: err,
        attempts: tripAttempts,
      });
      recordLastAiCall({
        source: 'Cloud',
        model: BUNDLE_RETRY_MODEL,
        ok: false,
        attempts: 2,
        rawError: err,
      });
    }
  }

  // Fallback ladder Step 3: deterministic seed tariffs / typical ranges (never blank)
  return {
    bundle: seedFallback,
    cloudCallsUsed,
    usedSilentRetry,
  };
}
