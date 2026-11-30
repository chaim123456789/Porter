export type LastAiCallSource = 'Cloud' | 'Nano' | 'saved plan';

export type FirstEngineAsked = 'Nano' | 'Cloud' | 'Saved plan';

export interface LastAiCallRecord {
  source: LastAiCallSource;
  model: string;
  time: string;
  ok: boolean;
  attempts: number;
  rawError: string | null;
  nanoTriedFirst?: boolean;
  firstEngineAsked?: FirstEngineAsked;
  nanoReady?: boolean;
  nanoPassedChecks?: boolean | null;
  nanoDurationMs?: number | null;
  nanoContextChars?: number | null;
  nanoRejectionReason?: string | null;
  offline?: boolean;
  cloudReason?: string | null;
}

export interface TripCallAttemptRecord {
  attempt: number;
  model: string;
  ms: number;
  outcome: string;
  answerChars: number;
}

export interface LastTripCallRecord {
  model: string;
  grounded: boolean;
  sourcesCount: number;
  ms: number;
  time: string;
  rawError: string | null;
  attempts: TripCallAttemptRecord[];
}

type Listener = (record: LastAiCallRecord | null) => void;
type TripCallListener = (record: LastTripCallRecord | null) => void;
type RetryStatusListener = (message: string | null) => void;

let currentRecord: LastAiCallRecord | null = null;
const listeners = new Set<Listener>();

let currentTripCallRecord: LastTripCallRecord | null = null;
const tripCallListeners = new Set<TripCallListener>();

let currentRetryMessage: string | null = null;
const retryListeners = new Set<RetryStatusListener>();

function notifyListeners(): void {
  listeners.forEach((listener) => {
    try {
      listener(currentRecord);
    } catch {
      // Ignore subscriber errors
    }
  });
}

function notifyRetryListeners(): void {
  retryListeners.forEach((listener) => {
    try {
      listener(currentRetryMessage);
    } catch {
      // Ignore subscriber errors
    }
  });
}

export function setCloudRetryMessage(message: string | null): void {
  if (currentRetryMessage === message) return;
  currentRetryMessage = message;
  notifyRetryListeners();
}

export function getCloudRetryMessage(): string | null {
  return currentRetryMessage;
}

export function subscribeCloudRetryMessage(listener: RetryStatusListener): () => void {
  retryListeners.add(listener);
  return () => {
    retryListeners.delete(listener);
  };
}

export function sanitizeAiError(err: unknown): string {
  let raw = '';
  if (err instanceof Error) {
    const withCode = err as Error & {
      code?: unknown;
      status?: unknown;
      customErrorData?: { status?: unknown };
    };
    const statusNum =
      typeof withCode.status === 'number'
        ? withCode.status
        : typeof withCode.customErrorData?.status === 'number'
          ? withCode.customErrorData.status
          : null;
    const codePart =
      typeof withCode.code === 'string' &&
      withCode.code.trim() &&
      !err.message.includes(withCode.code)
        ? `[${withCode.code.trim()}] `
        : '';
    const statusPart =
      statusNum !== null && !err.message.includes(String(statusNum))
        ? `(HTTP ${statusNum}) `
        : '';
    raw = `${codePart}${statusPart}${err.message || err.name || 'Error'}`.trim();
  } else if (typeof err === 'string') {
    raw = err.trim();
  } else if (err && typeof err === 'object') {
    try {
      raw = JSON.stringify(err);
    } catch {
      raw = String(err);
    }
  } else {
    raw = String(err ?? 'Unknown error');
  }

  if (!raw) {
    raw = 'Unknown error';
  }

  // Strip API keys, Bearer tokens, JWTs, query key/token params, and long opaque IDs
  return raw
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[redacted-key]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted-token]')
    .replace(
      /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g,
      '[redacted-token]'
    )
    .replace(/([?&](?:key|apiKey|token|access_token|secret)=)[^&\s"']+/gi, '$1[redacted]')
    .replace(
      /((?:api[_-]?key|token|secret|password|authorization)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
      '$1[redacted]'
    )
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, '[redacted-id]');
}

export function recordLastAiCall(params: {
  source: LastAiCallSource;
  model: string;
  ok: boolean;
  attempts?: number;
  rawError?: unknown;
  nanoTriedFirst?: boolean;
  firstEngineAsked?: FirstEngineAsked;
  nanoReady?: boolean;
  nanoPassedChecks?: boolean | null;
  nanoDurationMs?: number | null;
  nanoContextChars?: number | null;
  nanoRejectionReason?: string | null;
  offline?: boolean;
  cloudReason?: string | null;
}): LastAiCallRecord {
  const hasError =
    params.rawError !== undefined && params.rawError !== null && params.rawError !== '';
  const record: LastAiCallRecord = {
    source: params.source,
    model: params.model,
    time: new Date().toISOString(),
    ok: params.ok,
    attempts:
      typeof params.attempts === 'number' && params.attempts >= 1
        ? params.attempts
        : 1,
    rawError: hasError ? sanitizeAiError(params.rawError) : null,
    ...(typeof params.nanoTriedFirst === 'boolean'
      ? { nanoTriedFirst: params.nanoTriedFirst }
      : {}),
    ...(params.firstEngineAsked !== undefined
      ? { firstEngineAsked: params.firstEngineAsked }
      : {}),
    ...(typeof params.nanoReady === 'boolean'
      ? { nanoReady: params.nanoReady }
      : {}),
    ...(params.nanoPassedChecks !== undefined
      ? { nanoPassedChecks: params.nanoPassedChecks }
      : {}),
    ...(params.nanoDurationMs !== undefined
      ? { nanoDurationMs: params.nanoDurationMs }
      : {}),
    ...(params.nanoContextChars !== undefined
      ? { nanoContextChars: params.nanoContextChars }
      : {}),
    ...(params.nanoRejectionReason !== undefined
      ? { nanoRejectionReason: params.nanoRejectionReason }
      : {}),
    ...(typeof params.offline === 'boolean'
      ? { offline: params.offline }
      : {}),
    ...(params.cloudReason !== undefined
      ? { cloudReason: params.cloudReason }
      : {}),
  };
  currentRecord = record;
  notifyListeners();
  return record;
}

export function getLastAiCall(): LastAiCallRecord | null {
  return currentRecord;
}

export function clearLastAiCall(): void {
  currentRecord = null;
  notifyListeners();
}

export function subscribeLastAiCall(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notifyTripCallListeners(): void {
  tripCallListeners.forEach((listener) => {
    try {
      listener(currentTripCallRecord);
    } catch {
      // Ignore subscriber errors
    }
  });
}

export function recordLastTripCall(params: {
  model: string;
  grounded: boolean;
  sourcesCount: number;
  ms: number;
  rawError?: unknown;
  attempts?: TripCallAttemptRecord[];
}): LastTripCallRecord {
  const hasError =
    params.rawError !== undefined && params.rawError !== null && params.rawError !== '';
  const record: LastTripCallRecord = {
    model: params.model,
    grounded: Boolean(params.grounded),
    sourcesCount:
      typeof params.sourcesCount === 'number' && Number.isFinite(params.sourcesCount)
        ? Math.max(0, Math.round(params.sourcesCount))
        : 0,
    ms:
      typeof params.ms === 'number' && Number.isFinite(params.ms)
        ? Math.max(0, Math.round(params.ms))
        : 0,
    time: new Date().toISOString(),
    rawError: hasError ? sanitizeAiError(params.rawError) : null,
    attempts: Array.isArray(params.attempts) ? [...params.attempts] : [],
  };
  currentTripCallRecord = record;
  notifyTripCallListeners();
  return record;
}

export function getLastTripCall(): LastTripCallRecord | null {
  return currentTripCallRecord;
}

export function subscribeLastTripCall(listener: TripCallListener): () => void {
  tripCallListeners.add(listener);
  return () => {
    tripCallListeners.delete(listener);
  };
}
