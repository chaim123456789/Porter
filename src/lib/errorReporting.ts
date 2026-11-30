export interface CapturedError {
  id: string;
  message: string;
}

type Listener = (errors: CapturedError[]) => void;

const listeners = new Set<Listener>();
let capturedErrors: CapturedError[] = [];
let installed = false;

function notify(): void {
  const snapshot = [...capturedErrors];
  listeners.forEach((listener) => {
    try {
      listener(snapshot);
    } catch {
      // Avoid recursive error loops
    }
  });
}

function extractLocationFromStack(stack?: string): string | null {
  if (!stack) return null;
  const lines = stack.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('at ')) continue;
    const match = trimmed.match(/([^/\\()\s]+\.[a-zA-Z0-9]+:\d+(?::\d+)?)/);
    if (match && match[1]) {
      return match[1];
    }
  }
  return null;
}

export function formatRealError(
  err: unknown,
  filename?: string,
  lineno?: number,
  colno?: number
): string {
  let baseMessage = '';
  let stackLoc: string | null = null;

  if (err instanceof Error) {
    baseMessage = `${err.name || 'Error'}: ${err.message || String(err)}`;
    stackLoc = extractLocationFromStack(err.stack);
  } else if (typeof err === 'string') {
    baseMessage = err;
  } else if (err && typeof err === 'object' && 'message' in err) {
    baseMessage = String((err as { message?: unknown }).message ?? err);
  } else {
    baseMessage = String(err ?? 'Unknown error');
  }

  let location = stackLoc;
  if (!location && filename) {
    const shortFile = filename.split('/').pop()?.split('?')[0] || filename;
    location = typeof lineno === 'number' && lineno > 0
      ? typeof colno === 'number' && colno > 0
        ? `${shortFile}:${lineno}:${colno}`
        : `${shortFile}:${lineno}`
      : shortFile;
  }

  return location ? `${baseMessage} at ${location}` : baseMessage;
}

export function reportRuntimeError(formattedMessage: string): void {
  const clean = formattedMessage.trim() || 'Unknown error';
  if (capturedErrors.some((item) => item.message === clean)) {
    return;
  }
  capturedErrors = [
    ...capturedErrors.slice(-4),
    {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      message: clean,
    },
  ];
  notify();
}

export function clearRuntimeErrors(): void {
  capturedErrors = [];
  notify();
}

export function subscribeRuntimeErrors(listener: Listener): () => void {
  listeners.add(listener);
  listener([...capturedErrors]);
  return () => {
    listeners.delete(listener);
  };
}

function isIgnoredViteHmrWebSocketError(err: unknown, filename?: string): boolean {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : err && typeof err === 'object' && 'message' in err
          ? String((err as { message?: unknown }).message ?? '')
          : '';
  const stack = err instanceof Error ? err.stack ?? '' : '';
  const combined = `${message} ${stack} ${filename ?? ''}`;
  return (
    combined.includes('WebSocket closed without opened') ||
    (combined.includes('@vite/client') && combined.includes('WebSocket'))
  );
}

export function installGlobalErrorHandlers(): void {
  if (installed || typeof window === 'undefined') {
    return;
  }
  installed = true;

  window.addEventListener('error', (event) => {
    const err = event.error ?? event.message;
    if (isIgnoredViteHmrWebSocketError(err, event.filename)) {
      return;
    }
    const formatted = formatRealError(
      err,
      event.filename,
      event.lineno,
      event.colno
    );
    console.error('Unhandled window error:', err);
    reportRuntimeError(formatted);
  });

  window.addEventListener('unhandledrejection', (event) => {
    if (isIgnoredViteHmrWebSocketError(event.reason)) {
      event.preventDefault();
      return;
    }
    const formatted = formatRealError(event.reason);
    console.error('Unhandled promise rejection:', event.reason);
    reportRuntimeError(formatted);
  });
}
