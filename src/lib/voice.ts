import { blobToBase64, transcribeAudioRecording } from './extract';

interface SpeechRecognitionAlternative {
  transcript: string;
}

interface SpeechRecognitionResultItem {
  0: SpeechRecognitionAlternative;
}

interface SpeechRecognitionEventLike extends Event {
  results: ArrayLike<SpeechRecognitionResultItem>;
}

interface SpeechRecognitionErrorEventLike extends Event {
  error?: string;
}

interface SpeechRecognitionInstance {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  continuous: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionInstance;

function getSpeechRecognitionCtor(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

export const MAX_VOICE_RECORDING_MS = 3 * 60 * 1000;
export const MAX_VOICE_RECORDING_MESSAGE =
  'Recording stopped at 3 minutes. Check the text, then send, or record again.';

export interface VoiceController {
  stop: () => void;
}

export function startVoiceCapture(callbacks: {
  onTranscript: (text: string) => void;
  onError: (message: string) => void;
  onStop: () => void;
}): VoiceController {
  let active = true;
  let stoppedByLimit = false;
  let stopReported = false;
  let hadFatalError = false;
  let sessionRunning = false;
  let committedText = '';
  let sessionText = '';
  let recognition: SpeechRecognitionInstance | null = null;
  let mediaRecorder: MediaRecorder | null = null;
  let mediaStream: MediaStream | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let limitTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = () => {
    if (restartTimer !== null) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (limitTimer !== null) {
      clearTimeout(limitTimer);
      limitTimer = null;
    }
  };

  const reportStop = () => {
    if (stopReported) return;
    stopReported = true;
    callbacks.onStop();
  };

  const stopTracks = () => {
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => t.stop());
      mediaStream = null;
    }
  };

  const finalizeSpeech = () => {
    clearTimers();
    if (sessionText) {
      committedText = [committedText, sessionText].filter(Boolean).join(' ');
      sessionText = '';
    }
    if (committedText) {
      callbacks.onTranscript(committedText);
    }
    reportStop();
    if (stoppedByLimit) {
      callbacks.onError(MAX_VOICE_RECORDING_MESSAGE);
    } else if (!committedText && !hadFatalError) {
      callbacks.onError('No speech heard.');
    }
  };

  const startMediaFallback = async () => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      active = false;
      hadFatalError = true;
      clearTimers();
      reportStop();
      callbacks.onError('Not connected. Speech recognition needs a connection.');
      return;
    }

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function' ||
      typeof MediaRecorder === 'undefined'
    ) {
      active = false;
      hadFatalError = true;
      clearTimers();
      reportStop();
      callbacks.onError('Voice input is not supported in this browser.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!active) {
        stream.getTracks().forEach((t) => t.stop());
        reportStop();
        return;
      }
      mediaStream = stream;
      const chunks: Blob[] = [];
      const preferredMime = MediaRecorder.isTypeSupported('audio/webm')
        ? 'audio/webm'
        : MediaRecorder.isTypeSupported('audio/mp4')
          ? 'audio/mp4'
          : '';
      const recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);
      mediaRecorder = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunks.push(ev.data);
        }
      };

      recorder.onstop = async () => {
        clearTimers();
        stopTracks();
        reportStop();
        const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size < 100) {
          callbacks.onError(
            stoppedByLimit ? MAX_VOICE_RECORDING_MESSAGE : 'No speech heard.'
          );
          return;
        }
        try {
          const base64 = await blobToBase64(blob);
          const transcript = await transcribeAudioRecording(
            base64,
            recorder.mimeType || 'audio/webm'
          );
          if (transcript) {
            callbacks.onTranscript(transcript);
          }
          if (stoppedByLimit) {
            callbacks.onError(MAX_VOICE_RECORDING_MESSAGE);
          }
        } catch (err) {
          callbacks.onError(
            stoppedByLimit
              ? MAX_VOICE_RECORDING_MESSAGE
              : err instanceof Error
                ? err.message
                : 'Could not transcribe voice input.'
          );
        }
      };

      recorder.start();
    } catch {
      active = false;
      hadFatalError = true;
      clearTimers();
      stopTracks();
      reportStop();
      callbacks.onError('Microphone access was blocked.');
    }
  };

  limitTimer = setTimeout(() => {
    if (!active) return;
    stoppedByLimit = true;
    active = false;
    if (restartTimer !== null) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    try {
      recognition?.stop();
    } catch {
      // Ignore
    }
    try {
      if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        mediaRecorder.stop();
      }
    } catch {
      // Ignore
    }
    if (!sessionRunning && (!mediaRecorder || mediaRecorder.state === 'inactive')) {
      finalizeSpeech();
    }
  }, MAX_VOICE_RECORDING_MS);

  const SpeechCtor = getSpeechRecognitionCtor();

  const startSpeechSession = () => {
    if (!active || !SpeechCtor) return;
    try {
      const rec = new SpeechCtor();
      recognition = rec;
      rec.lang = 'en-GB';
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      rec.continuous = true;
      sessionText = '';

      rec.onresult = (ev) => {
        let combined = '';
        for (let i = 0; i < ev.results.length; i++) {
          combined += ev.results[i][0].transcript + ' ';
        }
        sessionText = combined.trim();
        const full = [committedText, sessionText].filter(Boolean).join(' ');
        if (full) {
          callbacks.onTranscript(full);
        }
      };

      rec.onerror = (ev) => {
        if (ev.error === 'no-speech' && active) {
          // Keep listening through pauses; onend will restart if browser ends session
          return;
        }
        if (ev.error === 'aborted') {
          return;
        }
        if (ev.error === 'network') {
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            active = false;
            hadFatalError = true;
            sessionRunning = false;
            clearTimers();
            reportStop();
            callbacks.onError('Not connected. Speech recognition needs a connection.');
            return;
          }
          if (!committedText && !sessionText) {
            sessionRunning = false;
            recognition = null;
            void startMediaFallback();
            return;
          }
          return;
        }
        if (
          ev.error === 'not-allowed' ||
          ev.error === 'service-not-allowed' ||
          ev.error === 'audio-capture'
        ) {
          active = false;
          hadFatalError = true;
          sessionRunning = false;
          clearTimers();
          reportStop();
          callbacks.onError(
            ev.error === 'audio-capture'
              ? 'No microphone found.'
              : 'Microphone access was blocked.'
          );
          return;
        }
        active = false;
        hadFatalError = true;
        sessionRunning = false;
        clearTimers();
        reportStop();
        callbacks.onError(
          ev.error
            ? `Speech recognition failed (${ev.error}).`
            : 'Speech recognition failed.'
        );
      };

      rec.onend = () => {
        sessionRunning = false;
        if (sessionText) {
          committedText = [committedText, sessionText].filter(Boolean).join(' ');
          sessionText = '';
          callbacks.onTranscript(committedText);
        }
        if (active) {
          // Browser stopped recognition during a pause — restart while user is still recording
          restartTimer = setTimeout(() => {
            restartTimer = null;
            if (active) {
              startSpeechSession();
            }
          }, 120);
          return;
        }
        finalizeSpeech();
      };

      sessionRunning = true;
      rec.start();
    } catch {
      sessionRunning = false;
      recognition = null;
      if (active && !committedText) {
        void startMediaFallback();
      } else {
        active = false;
        finalizeSpeech();
      }
    }
  };

  if (SpeechCtor) {
    startSpeechSession();
  } else {
    void startMediaFallback();
  }

  return {
    stop: () => {
      if (!active && stopReported) return;
      active = false;
      if (restartTimer !== null) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      if (limitTimer !== null) {
        clearTimeout(limitTimer);
        limitTimer = null;
      }
      try {
        recognition?.stop();
      } catch {
        // Ignore
      }
      try {
        if (mediaRecorder && mediaRecorder.state !== 'inactive') {
          mediaRecorder.stop();
        }
      } catch {
        // Ignore
      }
      if (!sessionRunning && (!mediaRecorder || mediaRecorder.state === 'inactive')) {
        finalizeSpeech();
      }
      stopTracks();
    },
  };
}
