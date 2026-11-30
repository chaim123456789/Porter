import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, Mic, Paperclip, Square } from 'lucide-react';
import type { ExtractedBooking, FlightLookupResult } from '../types';
import {
  blobToBase64,
  EMPTY_EXTRACTED_BOOKING,
  parseInput,
  parseTypedInputs,
} from '../lib/parseInput';
import { getCloudRetryMessage, subscribeCloudRetryMessage } from '../lib/lastAiCall';
import { startVoiceCapture, type VoiceController } from '../lib/voice';

export interface ExtractionDraft {
  draftId: string;
  source: 'text' | 'upload' | 'voice';
  transcript: string | null;
  rawTypedText?: string | null;
  extracted: ExtractedBooking;
  flightLookup: FlightLookupResult;
  flightLookupAttempted: boolean;
  previewImageUrl?: string | null;
  previewImageUrls?: string[];
  attachmentName?: string | null;
  noticeBanner?: string | null;
  errorReason?: string | null;
  isAppCheckError?: boolean;
}

const EMPTY_FLIGHT_LOOKUP: FlightLookupResult = {
  found: false,
  airportIata: null,
  airportName: null,
  airportCountry: null,
  landingLocalISO: null,
};

function createDraftId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `draft-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export type ExampleTripId = 'heathrow' | 'zurich' | 'london';

const EXAMPLE_TRIPS: ReadonlyArray<{
  id: ExampleTripId;
  title: string;
  subtitle: string;
  hidden?: boolean;
}> = [
  {
    id: 'heathrow',
    title: 'London Heathrow (LHR) to Westminster',
    subtitle: 'Existing example · GBP',
    hidden: true,
  },
  {
    id: 'zurich',
    title: 'Zurich',
    subtitle: 'Zurich Airport (ZRH) to Walhalla Hotel · CHF',
  },
  {
    id: 'london',
    title: 'London (from New York)',
    subtitle: 'London Heathrow Terminal 5 (LHR) to British Museum · GBP',
  },
];

interface SetupScreenProps {
  isOnline: boolean;
  autoStartVoice?: boolean;
  hasSavedTrip?: boolean;
  flightInputValue?: string;
  onFlightInputChange?: (value: string) => void;
  hotelInputValue?: string;
  onHotelInputChange?: (value: string) => void;
  spokenTranscriptValue?: string;
  onSpokenTranscriptChange?: (value: string) => void;
  onAutoVoiceHandled?: () => void;
  onExtracted: (draft: ExtractionDraft) => void;
  onLoadExample: (exampleId?: ExampleTripId) => void;
  onCancelTrip?: () => void;
}

interface SpeechRecognitionAlternative {
  transcript: string;
}

interface SpeechRecognitionResultItem {
  isFinal: boolean;
  0: SpeechRecognitionAlternative;
}

interface SpeechRecognitionEventLike extends Event {
  results: ArrayLike<SpeechRecognitionResultItem>;
}

interface SpeechRecognitionErrorEventLike extends Event {
  error?: string;
  message?: string;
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

function mapSpeechErrorReason(errorCode: string | undefined): string {
  switch (errorCode) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone blocked. Allow microphone access or type your details below.';
    case 'no-speech':
      return 'No speech heard. Type or paste your details below.';
    case 'audio-capture':
      return 'No microphone found. Type or paste your details below.';
    case 'network':
      return 'Not connected. Speech recognition needs a connection, or type your details below.';
    case 'language-not-supported':
      return 'British English speech recognition is unavailable here. Type or paste your details below.';
    case 'aborted':
      return 'Voice input stopped. Edit or type your details below.';
    default:
      return errorCode
        ? `Speech recognition failed (${errorCode}). Type or paste your details below.`
        : 'Speech recognition failed. Type or paste your details below.';
  }
}

export const SetupScreen: React.FC<SetupScreenProps> = ({
  isOnline,
  autoStartVoice,
  hasSavedTrip = false,
  flightInputValue,
  onFlightInputChange,
  hotelInputValue,
  onHotelInputChange,
  spokenTranscriptValue,
  onSpokenTranscriptChange,
  onAutoVoiceHandled,
  onExtracted,
  onLoadExample,
  onCancelTrip,
}) => {
  const [localFlightInput, setLocalFlightInput] = useState('');
  const [localHotelInput, setLocalHotelInput] = useState('');
  const [localSpokenTranscript, setLocalSpokenTranscript] = useState('');

  const flightInput = flightInputValue ?? localFlightInput;
  const setFlightInput = (val: string) => {
    setLocalFlightInput(val);
    onFlightInputChange?.(val);
  };

  const hotelInput = hotelInputValue ?? localHotelInput;
  const setHotelInput = (val: string) => {
    setLocalHotelInput(val);
    onHotelInputChange?.(val);
  };

  const spokenTranscript = spokenTranscriptValue ?? localSpokenTranscript;
  const setSpokenTranscript = (val: string) => {
    setLocalSpokenTranscript(val);
    onSpokenTranscriptChange?.(val);
  };

  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [showExampleChooser, setShowExampleChooser] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [liveTranscript, setLiveTranscript] = useState('');
  const [cloudRetryMessage, setCloudRetryMessage] = useState<string | null>(() =>
    getCloudRetryMessage()
  );

  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);
  const voiceRef = useRef<VoiceController | null>(null);
  const speechTranscriptRef = useRef<string>('');
  const voiceHandledRef = useRef<boolean>(false);

  useEffect(() => {
    const unsub = subscribeCloudRetryMessage((msg) => {
      setCloudRetryMessage(msg);
    });
    return () => {
      unsub();
      try {
        voiceRef.current?.stop();
        recognitionRef.current?.stop();
      } catch {
        // Ignore cleanup errors
      }
    };
  }, []);

  useEffect(() => {
    if (autoStartVoice && !isRecording && !isLoading) {
      onAutoVoiceHandled?.();
      handleStartRecording();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStartVoice]);

  const handleAttachmentChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    setError(null);
    const selectedFiles = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (selectedFiles.length === 0) return;

    const { extractBookingUploadSafe, prepareUploadFiles } = await import('../lib/extract');
    const prepared = await prepareUploadFiles(selectedFiles, { readBase64: isOnline });
    if (prepared.error) {
      setError(prepared.error);
      return;
    }

    const previewImageUrls = prepared.previewImageUrls;
    const previewImageUrl = previewImageUrls[0] ?? null;
    const attachmentName = prepared.attachmentNames.join(', ') || 'Booking confirmation';

    if (!isOnline) {
      const offlineNotice = prepared.tooManyFilesNotice
        ? `${prepared.tooManyFilesNotice} Reading photos needs a connection. Type the details instead.`
        : 'Reading photos needs a connection. Type the details instead.';
      onExtracted({
        draftId: createDraftId(),
        source: 'upload',
        transcript: null,
        extracted: { ...EMPTY_EXTRACTED_BOOKING },
        flightLookup: { ...EMPTY_FLIGHT_LOOKUP },
        flightLookupAttempted: false,
        previewImageUrl,
        previewImageUrls,
        attachmentName,
        noticeBanner: offlineNotice,
        errorReason: 'Not connected',
        isAppCheckError: false,
      });
      return;
    }

    setIsLoading(true);
    try {
      const outcome = await extractBookingUploadSafe({
        inlineDataList: prepared.inlineDataList,
      });

      onExtracted({
        draftId: createDraftId(),
        source: 'upload',
        transcript: null,
        extracted: outcome.extracted,
        flightLookup: { ...EMPTY_FLIGHT_LOOKUP },
        flightLookupAttempted: false,
        previewImageUrl,
        previewImageUrls,
        attachmentName,
        noticeBanner: prepared.tooManyFilesNotice,
        errorReason: outcome.errorReason,
        isAppCheckError: outcome.isAppCheckError,
      });
    } catch (err) {
      console.error('Upload handling error:', err);
      onExtracted({
        draftId: createDraftId(),
        source: 'upload',
        transcript: null,
        extracted: { ...EMPTY_EXTRACTED_BOOKING },
        flightLookup: { ...EMPTY_FLIGHT_LOOKUP },
        flightLookupAttempted: false,
        previewImageUrl,
        previewImageUrls,
        attachmentName,
        noticeBanner: prepared.tooManyFilesNotice,
        errorReason: err instanceof Error ? err.message : 'Unable to process the selected booking.',
        isAppCheckError: false,
      });
    } finally {
      setIsLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const hasFlight = flightInput.trim().length > 0;
    const hasHotel = hotelInput.trim().length > 0;
    const hasSpoken = spokenTranscript.trim().length > 0;

    if (!hasFlight && !hasHotel && !hasSpoken) {
      setError("Enter a flight or booking number, where you're staying, plain text, or upload a booking.");
      return;
    }

    const rawTypedText =
      [flightInput.trim(), hotelInput.trim()].filter(Boolean).join('\n') || null;
    const source: ExtractionDraft['source'] = hasSpoken ? 'voice' : 'text';
    const transcriptForDraft = hasSpoken ? spokenTranscript.trim() : null;

    if (isOnline) {
      setIsLoading(true);
      try {
        const extractionPrompt = [
          hasFlight
            ? `Flight, booking number or arrival airport input: ${flightInput.trim()}`
            : '',
          hasHotel ? `Where are you staying input: ${hotelInput.trim()}` : '',
          hasSpoken ? `Spoken input: ${spokenTranscript.trim()}` : '',
        ]
          .filter(Boolean)
          .join('\n');

        const { extractFrontPageDetails } = await import('../lib/extract');
        const extractedFields = await extractFrontPageDetails(extractionPrompt);

        const airportName = extractedFields.arrivalAirport;
        const iataMatch = airportName
          ? airportName.match(/\(([A-Z]{3})\)/)?.[1] ??
            airportName.match(/^([A-Z]{3})$/)?.[1] ??
            null
          : null;
        const datePart =
          extractedFields.flightDate ?? new Date().toISOString().slice(0, 10);
        const landingLocalISO = extractedFields.landingTime
          ? `${datePart}T${extractedFields.landingTime}`
          : null;
        const fallbackBookingRef =
          !extractedFields.flightNumber && !airportName && hasFlight
            ? parseTypedInputs(flightInput, hotelInput).bookingReference
            : null;

        onExtracted({
          draftId: createDraftId(),
          source,
          transcript: transcriptForDraft,
          rawTypedText,
          extracted: {
            ...EMPTY_EXTRACTED_BOOKING,
            flightNumber: extractedFields.flightNumber,
            bookingReference: fallbackBookingRef,
            flightDate: extractedFields.flightDate,
            hotelName: extractedFields.stayingAt,
            hotelPhone: null,
          },
          flightLookup: {
            ...EMPTY_FLIGHT_LOOKUP,
            found: Boolean(airportName || iataMatch || landingLocalISO),
            airportIata: iataMatch,
            airportName,
            landingLocalISO,
          },
          flightLookupAttempted: false,
        });
        return;
      } catch (err) {
        console.warn('Front-page Cloud extraction failed, falling back to parseTypedInputs:', err);
      } finally {
        setIsLoading(false);
      }
    }

    const fallbackFirstInput = [flightInput.trim(), spokenTranscript.trim()]
      .filter(Boolean)
      .join(' ');
    const parsed = parseTypedInputs(fallbackFirstInput, hotelInput);
    const landingLocalISO = parsed.arrivalTime
      ? `${new Date().toISOString().slice(0, 10)}T${parsed.arrivalTime}`
      : null;

    onExtracted({
      draftId: createDraftId(),
      source,
      transcript: transcriptForDraft,
      rawTypedText,
      extracted: {
        ...EMPTY_EXTRACTED_BOOKING,
        flightNumber: parsed.flightNumber,
        bookingReference: parsed.bookingReference,
        hotelName: parsed.hotelName,
        hotelPhone: null,
      },
      flightLookup: {
        ...EMPTY_FLIGHT_LOOKUP,
        landingLocalISO,
      },
      flightLookupAttempted: false,
    });
  };

  const finishVoiceToConfirm = (transcript: string, errorReason: string | null) => {
    const cleanTranscript = transcript.trim();
    const parsed = parseInput(cleanTranscript);
    const landingLocalISO = parsed.arrivalTime
      ? `${new Date().toISOString().slice(0, 10)}T${parsed.arrivalTime}`
      : null;

    onExtracted({
      draftId: createDraftId(),
      source: 'voice',
      transcript: cleanTranscript,
      extracted: {
        ...EMPTY_EXTRACTED_BOOKING,
        flightNumber: parsed.flightNumber,
        bookingReference: parsed.bookingReference,
        hotelName: parsed.hotelName,
        hotelPhone: null,
      },
      flightLookup: {
        ...EMPTY_FLIGHT_LOOKUP,
        landingLocalISO,
      },
      flightLookupAttempted: false,
      errorReason,
    });
  };

  const handleStartRecording = () => {
    if (isRecording) {
      voiceRef.current?.stop();
      setIsRecording(false);
      return;
    }

    setError(null);
    speechTranscriptRef.current = '';
    setLiveTranscript('');
    setIsRecording(true);
    voiceRef.current = startVoiceCapture({
      onTranscript: (spokenText) => {
        speechTranscriptRef.current = spokenText;
        setLiveTranscript(spokenText);
        setSpokenTranscript(spokenText);
      },
      onError: (msg) => {
        setError(msg);
      },
      onStop: () => {
        setIsRecording(false);
      },
    });
  };

  return (
    <section className="mx-auto w-full max-w-[480px] px-4 py-8 sm:py-12">
      <div className="space-y-2">
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl [text-wrap:balance]">
          Landing somewhere new?
        </h1>
        <p className="text-base leading-relaxed text-slate-600">
          Tell Porter your flight or hotel. Get the safe way to your door, even offline.
        </p>
      </div>

      <form
        onSubmit={handleSubmit}
        className="mt-6 space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs"
      >
        <div className="space-y-1.5">
          <label htmlFor="flight-input" className="block text-sm font-semibold text-slate-800">
            Flight, booking number or arrival airport
          </label>
          <input
            id="flight-input"
            type="text"
            value={flightInput}
            onChange={(e) => {
              setFlightInput(e.target.value);
              if (error) setError(null);
            }}
            placeholder="e.g. BA 106, booking ref, or Heathrow"
            autoComplete="off"
            disabled={isLoading}
            className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-base text-slate-900 placeholder:text-slate-400 focus:border-[#0F766E] focus:outline-none focus:ring-2 focus:ring-[#0F766E]/20 disabled:bg-slate-50"
          />
          <p className="text-xs text-slate-500">Enter the airport where you will land.</p>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="hotel-input" className="block text-sm font-semibold text-slate-800">
            Where are you staying?
          </label>
          <input
            id="hotel-input"
            type="text"
            value={hotelInput}
            onChange={(e) => {
              setHotelInput(e.target.value);
              if (error) setError(null);
            }}
            placeholder="Hotel, Airbnb or full address"
            autoComplete="off"
            disabled={isLoading}
            className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-base text-slate-900 placeholder:text-slate-400 focus:border-[#0F766E] focus:outline-none focus:ring-2 focus:ring-[#0F766E]/20 disabled:bg-slate-50"
          />
        </div>

        <input
          ref={uploadInputRef}
          type="file"
          multiple
          accept="image/*,application/pdf"
          onChange={(e) => void handleAttachmentChange(e)}
          className="hidden"
          aria-label="Upload ticket or booking"
        />

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => uploadInputRef.current?.click()}
            disabled={isLoading || isRecording}
            className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm font-semibold text-slate-800 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
          >
            <Paperclip className="h-4 w-4 text-[#0F766E] shrink-0" aria-hidden="true" />
            <span>Upload ticket or booking</span>
          </button>

          <button
            type="button"
            onClick={handleStartRecording}
            disabled={isLoading}
            aria-label={isRecording ? 'Tap to stop' : 'Speak it'}
            className={`inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border px-3.5 py-2.5 text-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-[#0F766E] ${
              isRecording
                ? 'border-red-300 bg-red-50 text-red-800 hover:bg-red-100'
                : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-50'
            }`}
          >
            {isRecording ? (
              <>
                <span className="h-2.5 w-2.5 rounded-full bg-red-600 animate-pulse shrink-0" aria-hidden="true" />
                <Square className="h-3.5 w-3.5 fill-current shrink-0" aria-hidden="true" />
                <span>Tap to stop</span>
              </>
            ) : (
              <>
                <Mic className="h-4 w-4 text-[#0F766E] shrink-0" aria-hidden="true" />
                <span>Speak it</span>
              </>
            )}
          </button>
        </div>

        {(isRecording || spokenTranscript.trim().length > 0) && (
          <div className="rounded-xl border border-teal-200 bg-teal-50/70 p-3 text-sm text-slate-800">
            {isRecording ? (
              <>
                <p className="text-xs font-semibold text-[#0F766E]">Listening…</p>
                <p className="mt-1 min-h-[1.25rem] text-slate-900">
                  {liveTranscript || "Say your flight or booking number and where you're staying."}
                </p>
              </>
            ) : (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="spoken-transcript-input"
                    className="text-xs font-semibold text-[#0F766E]"
                  >
                    Spoken text (check before tapping Add Trip)
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setSpokenTranscript('');
                      setLiveTranscript('');
                    }}
                    className="text-xs font-semibold text-slate-600 hover:text-slate-900"
                  >
                    Clear
                  </button>
                </div>
                <textarea
                  id="spoken-transcript-input"
                  rows={2}
                  value={spokenTranscript}
                  onChange={(e) => {
                    setSpokenTranscript(e.target.value);
                    if (error) setError(null);
                  }}
                  disabled={isLoading}
                  className="w-full rounded-lg border border-teal-200 bg-white px-2.5 py-2 text-sm text-slate-900 focus:border-[#0F766E] focus:outline-none focus:ring-2 focus:ring-[#0F766E]/20"
                />
              </div>
            )}
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-sm font-medium text-amber-950"
          >
            {error}
          </div>
        )}

        <div>
          <button
            type="submit"
            disabled={isLoading || isRecording}
            className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-[#0F766E] px-5 py-3 text-base font-semibold text-white transition-colors hover:bg-teal-800 disabled:cursor-not-allowed disabled:opacity-70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0F766E]"
          >
            <span>
              {isLoading ? (cloudRetryMessage ?? 'Reading your booking…') : 'Add Trip'}
            </span>
            {!isLoading && <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />}
          </button>
        </div>
      </form>

      <div className="mt-4 text-center">
        <button
          type="button"
          onClick={() => setShowExampleChooser((prev) => !prev)}
          aria-expanded={showExampleChooser}
          disabled={isLoading || isRecording}
          className="inline-flex min-h-[44px] items-center justify-center rounded-xl px-4 py-2 text-sm font-semibold text-[#0F766E] transition-colors hover:bg-teal-50 disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
        >
          Show me an example
        </button>

        {showExampleChooser && (
          <div
            role="region"
            aria-label="Choose an example trip"
            className="mt-2.5 space-y-2 rounded-2xl border border-slate-200 bg-white p-3 text-left shadow-xs"
          >
            <p className="px-1 text-xs font-semibold text-slate-600">
              Choose an example trip
            </p>
            {EXAMPLE_TRIPS.filter((ex) => !ex.hidden).map((ex) => (
              <button
                key={ex.id}
                type="button"
                disabled={isLoading || isRecording}
                onClick={() => {
                  setShowExampleChooser(false);
                  onLoadExample(ex.id);
                }}
                className="flex min-h-[44px] w-full flex-col justify-center rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-left transition-colors hover:border-[#0F766E] hover:bg-teal-50/50 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
              >
                <span className="text-sm font-semibold text-slate-900">{ex.title}</span>
                <span className="text-xs text-slate-600">{ex.subtitle}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
};
