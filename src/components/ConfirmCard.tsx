import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  Keyboard,
  Mic,
  Paperclip,
  RotateCcw,
  Square,
  Volume2,
} from 'lucide-react';
import type { ExtractedBooking, TripPlan } from '../types';
import type { ExtractionDraft } from './SetupScreen';
import { EMPTY_EXTRACTED_BOOKING, parseInput } from '../lib/parseInput';
import { startVoiceCapture, type VoiceController } from '../lib/voice';

interface ConfirmCardProps {
  draft: ExtractionDraft;
  isOnline: boolean;
  onConfirm: (plan: TripPlan) => void;
  onRetryVoice: () => void;
  onCancel: () => void;
}

function normalizeField(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === 'not found') {
    return null;
  }
  return trimmed;
}

function pickMergedValue(
  existing: string | null | undefined,
  incoming: string | null | undefined
): string | null {
  const cleanIncoming = normalizeField(incoming ?? '');
  if (cleanIncoming) return cleanIncoming;
  return normalizeField(existing ?? '');
}

function formatLandingForInput(iso: string | null): string {
  if (!iso) return '';
  const match = iso.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})/);
  return match ? match[1] : iso;
}

function checkIsMissingRequired(
  fields: ExtractedBooking,
  airportName: string,
  airportIata: string
): boolean {
  const hasFlight = Boolean((fields.flightNumber ?? '').trim());
  const hasBookingRef = Boolean((fields.bookingReference ?? '').trim());
  const hasAirport = Boolean(airportName.trim() || airportIata.trim());
  const hasHotel = Boolean((fields.hotelName ?? '').trim());
  return (!hasFlight && !hasBookingRef && !hasAirport) || !hasHotel;
}

function buildDraftPlan(
  values: ExtractedBooking,
  landingLocalISO: string | null,
  airport: { iata: string | null; name: string | null; country: string | null }
): TripPlan {
  const now = new Date().toISOString();
  let expiresAt: string | null = null;
  if (landingLocalISO) {
    const landingMs = Date.parse(landingLocalISO);
    if (!Number.isNaN(landingMs)) {
      expiresAt = new Date(landingMs + 24 * 60 * 60 * 1000).toISOString();
    }
  }

  return {
    id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `trip-${Date.now()}`,
    createdAt: now,
    lastUpdated: now,
    expiresAt,
    flight: {
      number: values.flightNumber ?? values.bookingReference ?? null,
      landingLocalISO,
    },
    airport: {
      iata: airport.iata,
      name: airport.name,
      country: airport.country,
      lat: null,
      lon: null,
    },
    altAirports: [],
    hotel: {
      name: values.hotelName,
      address: null,
      addressLocal: null,
      localLang: null,
      phone: null,
      entranceNote: values.entranceNote,
      receptionNote: values.receptionNote,
      lateArrivalPolicy: values.lateArrivalPolicy,
      cancellationPolicy: values.cancellationPolicy,
      lat: null,
      lon: null,
    },
    options: [],
    verifiedRoute: false,
    isSample: false,
  };
}

export const ConfirmCard: React.FC<ConfirmCardProps> = ({
  draft,
  isOnline,
  onConfirm,
  onRetryVoice,
  onCancel,
}) => {
  const [fields, setFields] = useState<ExtractedBooking>(draft.extracted);
  const [transcript, setTranscript] = useState<string>(draft.transcript ?? '');
  const [landingTime, setLandingTime] = useState<string>(
    formatLandingForInput(draft.flightLookup.landingLocalISO)
  );
  const [airportName, setAirportName] = useState<string>(draft.flightLookup.airportName ?? '');
  const [airportIata, setAirportIata] = useState<string>(draft.flightLookup.airportIata ?? '');

  const [hasBeenMissing, setHasBeenMissing] = useState<boolean>(() =>
    checkIsMissingRequired(
      draft.extracted,
      draft.flightLookup.airportName ?? '',
      draft.flightLookup.airportIata ?? ''
    )
  );
  const [activeMissingInput, setActiveMissingInput] = useState<'upload' | 'speak' | 'type' | null>(null);
  const [missingTypedText, setMissingTypedText] = useState('');
  const [missingSpokenText, setMissingSpokenText] = useState('');
  const [isRecordingMissing, setIsRecordingMissing] = useState(false);
  const [isExtractingMissing, setIsExtractingMissing] = useState(false);
  const [missingError, setMissingError] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const [extraPreviewUrls, setExtraPreviewUrls] = useState<string[]>([]);
  const [extraAttachmentNames, setExtraAttachmentNames] = useState<string[]>([]);

  const dirtyFieldsRef = useRef<Set<string>>(new Set());
  const activeDraftIdRef = useRef<string>(draft.draftId);
  const missingUploadInputRef = useRef<HTMLInputElement | null>(null);
  const voiceRef = useRef<VoiceController | null>(null);
  const extraPreviewUrlsRef = useRef<string[]>([]);

  extraPreviewUrlsRef.current = extraPreviewUrls;

  useEffect(() => {
    return () => {
      try {
        voiceRef.current?.stop();
      } catch {
        // Ignore cleanup errors
      }
      extraPreviewUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    };
  }, []);

  useEffect(() => {
    if (activeDraftIdRef.current !== draft.draftId) {
      activeDraftIdRef.current = draft.draftId;
      dirtyFieldsRef.current = new Set();
      try {
        voiceRef.current?.stop();
      } catch {
        // Ignore cleanup errors
      }
      extraPreviewUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      setExtraPreviewUrls([]);
      setExtraAttachmentNames([]);
      setFields(draft.extracted);
      setTranscript(draft.transcript ?? '');
      const nextLanding = formatLandingForInput(draft.flightLookup.landingLocalISO);
      const nextAirportName = draft.flightLookup.airportName ?? '';
      const nextAirportIata = draft.flightLookup.airportIata ?? '';
      setLandingTime(nextLanding);
      setAirportName(nextAirportName);
      setAirportIata(nextAirportIata);
      setHasBeenMissing(
        checkIsMissingRequired(draft.extracted, nextAirportName, nextAirportIata)
      );
      setActiveMissingInput(null);
      setMissingTypedText('');
      setMissingSpokenText('');
      setIsRecordingMissing(false);
      setIsExtractingMissing(false);
      setMissingError(null);
      setLocalNotice(null);
    }
  }, [draft]);

  const hasFlightValue = Boolean((fields.flightNumber ?? '').trim());
  const hasBookingRefValue = Boolean((fields.bookingReference ?? '').trim());
  const hasAirportValue = Boolean(airportName.trim() || airportIata.trim());
  const hasHotelValue = Boolean((fields.hotelName ?? '').trim());
  const isMissingRequired =
    (!hasFlightValue && !hasBookingRefValue && !hasAirportValue) || !hasHotelValue;
  const hasVisibleNotice = isMissingRequired;

  useEffect(() => {
    if (isMissingRequired && !hasBeenMissing) {
      setHasBeenMissing(true);
    }
  }, [isMissingRequired, hasBeenMissing]);

  const speechAvailable = typeof window !== 'undefined' && 'speechSynthesis' in window;

  const handleReadBack = () => {
    if (!speechAvailable) return;
    window.speechSynthesis.cancel();
    const parts: string[] = [];
    if (fields.flightNumber) parts.push(`Flight ${fields.flightNumber}.`);
    if (fields.hotelName) parts.push(`Hotel ${fields.hotelName}.`);
    if (parts.length === 0) return;
    const utterance = new SpeechSynthesisUtterance(parts.join(' '));
    window.speechSynthesis.speak(utterance);
  };

  const handleFieldChange = (key: keyof ExtractedBooking, value: string) => {
    dirtyFieldsRef.current.add(key);
    setFields((prev) => ({
      ...prev,
      [key]: value ? value : null,
    }));
  };

  const handleTranscriptChange = (nextTranscript: string) => {
    setTranscript(nextTranscript);
    const reparsed = parseInput(nextTranscript);
    setFields((prev) => ({
      ...prev,
      flightNumber: dirtyFieldsRef.current.has('flightNumber')
        ? prev.flightNumber
        : reparsed.flightNumber,
      bookingReference: dirtyFieldsRef.current.has('bookingReference')
        ? prev.bookingReference
        : reparsed.bookingReference,
      hotelName: dirtyFieldsRef.current.has('hotelName')
        ? prev.hotelName
        : reparsed.hotelName,
    }));
  };

  const applyMergedExtraction = (incoming: {
    flightNumber?: string | null;
    bookingReference?: string | null;
    flightDate?: string | null;
    hotelName?: string | null;
    hotelAddress?: string | null;
    hotelPhone?: string | null;
    lateArrivalPolicy?: string | null;
    cancellationPolicy?: string | null;
    receptionNote?: string | null;
    entranceNote?: string | null;
    airportName?: string | null;
    airportIata?: string | null;
    landingLocalISO?: string | null;
  }) => {
    setFields((prev) => ({
      ...EMPTY_EXTRACTED_BOOKING,
      ...prev,
      flightNumber: pickMergedValue(prev.flightNumber, incoming.flightNumber),
      bookingReference: pickMergedValue(prev.bookingReference, incoming.bookingReference),
      flightDate: pickMergedValue(prev.flightDate, incoming.flightDate),
      hotelName: pickMergedValue(prev.hotelName, incoming.hotelName),
      hotelAddress: pickMergedValue(prev.hotelAddress, incoming.hotelAddress),
      hotelPhone: pickMergedValue(prev.hotelPhone, incoming.hotelPhone),
      lateArrivalPolicy: pickMergedValue(prev.lateArrivalPolicy, incoming.lateArrivalPolicy),
      cancellationPolicy: pickMergedValue(prev.cancellationPolicy, incoming.cancellationPolicy),
      receptionNote: pickMergedValue(prev.receptionNote, incoming.receptionNote),
      entranceNote: pickMergedValue(prev.entranceNote, incoming.entranceNote),
    }));

    const nextAirportName = pickMergedValue(airportName, incoming.airportName);
    if (nextAirportName !== null) {
      setAirportName(nextAirportName);
    }
    const nextAirportIata = pickMergedValue(airportIata, incoming.airportIata);
    if (nextAirportIata !== null) {
      setAirportIata(nextAirportIata);
    }
    const nextLanding = pickMergedValue(landingTime, incoming.landingLocalISO);
    if (nextLanding !== null) {
      setLandingTime(formatLandingForInput(nextLanding));
    }
  };

  const runTextExtractionForMissing = async (rawText: string): Promise<boolean> => {
    const trimmed = rawText.trim();
    if (!trimmed) {
      setMissingError('Enter or speak your flight, airport, or hotel details first.');
      return false;
    }

    setMissingError(null);
    setLocalNotice(null);
    setIsExtractingMissing(true);
    const parsedLocal = parseInput(trimmed);

    try {
      if (isOnline) {
        try {
          const { extractFrontPageDetails } = await import('../lib/extract');
          const extractedFields = await extractFrontPageDetails(trimmed);
          const iataMatch = extractedFields.arrivalAirport
            ? extractedFields.arrivalAirport.match(/\(([A-Z]{3})\)/)?.[1] ??
              extractedFields.arrivalAirport.match(/^([A-Z]{3})$/)?.[1] ??
              null
            : null;
          const datePart =
            extractedFields.flightDate ??
            fields.flightDate ??
            new Date().toISOString().slice(0, 10);
          const nextLanding = extractedFields.landingTime
            ? `${datePart}T${extractedFields.landingTime}`
            : parsedLocal.arrivalTime
              ? `${datePart}T${parsedLocal.arrivalTime}`
              : null;

          applyMergedExtraction({
            flightNumber: extractedFields.flightNumber ?? parsedLocal.flightNumber,
            bookingReference:
              !extractedFields.flightNumber && !extractedFields.arrivalAirport
                ? parsedLocal.bookingReference
                : null,
            flightDate: extractedFields.flightDate,
            hotelName: extractedFields.stayingAt ?? parsedLocal.hotelName,
            airportName: extractedFields.arrivalAirport,
            airportIata: iataMatch,
            landingLocalISO: nextLanding,
          });
          return true;
        } catch (err) {
          console.warn('Missing-details cloud extraction failed, using local parser:', err);
        }
      }

      const datePart = fields.flightDate ?? new Date().toISOString().slice(0, 10);
      applyMergedExtraction({
        flightNumber: parsedLocal.flightNumber,
        bookingReference: parsedLocal.bookingReference,
        hotelName: parsedLocal.hotelName,
        landingLocalISO: parsedLocal.arrivalTime ? `${datePart}T${parsedLocal.arrivalTime}` : null,
      });
      return true;
    } finally {
      setIsExtractingMissing(false);
    }
  };

  const handleMissingUploadChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    setMissingError(null);
    setLocalNotice(null);
    const selectedFiles = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (selectedFiles.length === 0) return;

    const { extractBookingUploadSafe, prepareUploadFiles } = await import('../lib/extract');
    const prepared = await prepareUploadFiles(selectedFiles, { readBase64: isOnline });
    if (prepared.error) {
      setMissingError(prepared.error);
      return;
    }

    if (prepared.previewImageUrls.length > 0) {
      setExtraPreviewUrls((prev) => [...prev, ...prepared.previewImageUrls]);
    }
    if (prepared.attachmentNames.length > 0) {
      setExtraAttachmentNames((prev) => [...prev, ...prepared.attachmentNames]);
    }

    if (!isOnline) {
      const offlineMessage = prepared.tooManyFilesNotice
        ? `${prepared.tooManyFilesNotice} Reading photos needs a connection. Type the details instead.`
        : 'Reading photos needs a connection. Type the details instead.';
      setLocalNotice(offlineMessage);
      return;
    }

    if (prepared.tooManyFilesNotice) {
      setLocalNotice(prepared.tooManyFilesNotice);
    }

    setIsExtractingMissing(true);
    try {
      const outcome = await extractBookingUploadSafe({
        inlineDataList: prepared.inlineDataList,
      });
      if (outcome.errorReason) {
        setMissingError(outcome.errorReason);
        return;
      }
      applyMergedExtraction(outcome.extracted);
    } catch (err) {
      setMissingError(
        err instanceof Error ? err.message : 'Unable to process the selected booking.'
      );
    } finally {
      setIsExtractingMissing(false);
    }
  };

  const startMissingVoiceRecording = () => {
    if (isRecordingMissing) {
      voiceRef.current?.stop();
      setIsRecordingMissing(false);
      return;
    }
    setMissingError(null);
    setLocalNotice(null);
    setIsRecordingMissing(true);
    voiceRef.current = startVoiceCapture({
      onTranscript: (spokenText) => {
        setMissingSpokenText(spokenText);
      },
      onError: (msg) => {
        setMissingError(msg);
      },
      onStop: () => {
        setIsRecordingMissing(false);
      },
    });
  };

  const handleConfirmSubmit = (e?: React.FormEvent) => {
    e?.preventDefault();
    const normalized: ExtractedBooking = {
      flightNumber: normalizeField(fields.flightNumber ?? ''),
      bookingReference: normalizeField(fields.bookingReference ?? ''),
      flightDate: normalizeField(fields.flightDate ?? ''),
      hotelName: normalizeField(fields.hotelName ?? ''),
      hotelAddress: null,
      hotelPhone: null,
      lateArrivalPolicy: normalizeField(fields.lateArrivalPolicy ?? ''),
      cancellationPolicy: normalizeField(fields.cancellationPolicy ?? ''),
      receptionNote: normalizeField(fields.receptionNote ?? ''),
      entranceNote: normalizeField(fields.entranceNote ?? ''),
    };
    const finalLanding = normalizeField(landingTime);
    const plan = buildDraftPlan(normalized, finalLanding, {
      iata: normalizeField(airportIata),
      name: normalizeField(airportName),
      country: draft.flightLookup.airportCountry,
    });
    onConfirm(plan);
  };

  const basePreviewUrls =
    draft.previewImageUrls && draft.previewImageUrls.length > 0
      ? draft.previewImageUrls
      : draft.previewImageUrl
        ? [draft.previewImageUrl]
        : [];
  const allPreviewUrls = [...basePreviewUrls, ...extraPreviewUrls];
  const combinedAttachmentName = [
    draft.attachmentName,
    ...extraAttachmentNames,
  ]
    .filter((name): name is string => Boolean(name && name.trim()))
    .join(', ');

  const visibleBanner = localNotice ?? draft.noticeBanner ?? null;

  return (
    <section className="mx-auto w-full max-w-[480px] px-4 py-8 sm:py-10">
      <form
        onSubmit={handleConfirmSubmit}
        className="space-y-5 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs"
      >
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => {
              try {
                voiceRef.current?.stop();
              } catch {
                // Ignore cleanup errors
              }
              onCancel();
            }}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-[#0F766E]"
          >
            <ArrowLeft className="h-3.5 w-3.5 text-[#0F766E]" aria-hidden="true" />
            <span>Back</span>
          </button>

          {speechAvailable && (hasFlightValue || hasHotelValue) && (
            <button
              type="button"
              onClick={handleReadBack}
              className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 whitespace-nowrap"
            >
              <Volume2 className="h-4 w-4 text-[#0F766E]" aria-hidden="true" />
              <span>Read back</span>
            </button>
          )}
        </div>

        <div>
          <h1 className="text-xl font-bold text-slate-900">Is this right?</h1>
          <p className="mt-1 text-sm text-slate-600">
            Confirm your Flight and Hotel. Hotel address fills automatically after confirming.
          </p>
        </div>

        {(hasBeenMissing || isMissingRequired) && (
          <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-3">
            <input
              ref={missingUploadInputRef}
              type="file"
              multiple
              accept="image/*,application/pdf"
              onChange={(e) => void handleMissingUploadChange(e)}
              className="hidden"
              aria-label="Upload 1 or 2 more files"
            />
            <div className="grid grid-cols-3 gap-2" role="group" aria-label="Add missing details">
              <button
                type="button"
                disabled={isExtractingMissing}
                onClick={() => {
                  if (isRecordingMissing) {
                    voiceRef.current?.stop();
                    setIsRecordingMissing(false);
                  }
                  setActiveMissingInput('upload');
                  setMissingError(null);
                  missingUploadInputRef.current?.click();
                }}
                className={`inline-flex min-h-[44px] flex-col items-center justify-center gap-1 rounded-xl border px-2 py-2 text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-[#0F766E] ${
                  activeMissingInput === 'upload'
                    ? 'border-[#0F766E] bg-teal-50 text-[#0F766E]'
                    : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-100'
                }`}
              >
                <Paperclip className="h-4 w-4 text-[#0F766E]" aria-hidden="true" />
                <span>Upload</span>
              </button>

              <button
                type="button"
                disabled={isExtractingMissing}
                onClick={() => {
                  setActiveMissingInput('speak');
                  setMissingError(null);
                  if (!isRecordingMissing && !missingSpokenText.trim()) {
                    startMissingVoiceRecording();
                  }
                }}
                className={`inline-flex min-h-[44px] flex-col items-center justify-center gap-1 rounded-xl border px-2 py-2 text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-[#0F766E] ${
                  activeMissingInput === 'speak'
                    ? 'border-[#0F766E] bg-teal-50 text-[#0F766E]'
                    : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-100'
                }`}
              >
                <Mic className="h-4 w-4 text-[#0F766E]" aria-hidden="true" />
                <span>Speak</span>
              </button>

              <button
                type="button"
                disabled={isExtractingMissing}
                onClick={() => {
                  if (isRecordingMissing) {
                    voiceRef.current?.stop();
                    setIsRecordingMissing(false);
                  }
                  setActiveMissingInput('type');
                  setMissingError(null);
                }}
                className={`inline-flex min-h-[44px] flex-col items-center justify-center gap-1 rounded-xl border px-2 py-2 text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-[#0F766E] ${
                  activeMissingInput === 'type'
                    ? 'border-[#0F766E] bg-teal-50 text-[#0F766E]'
                    : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-100'
                }`}
              >
                <Keyboard className="h-4 w-4 text-[#0F766E]" aria-hidden="true" />
                <span>Type</span>
              </button>
            </div>

            {activeMissingInput === 'speak' && (
              <div className="space-y-2 rounded-xl border border-teal-200 bg-white p-3">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    disabled={isExtractingMissing}
                    onClick={startMissingVoiceRecording}
                    className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-[#0F766E] ${
                      isRecordingMissing
                        ? 'border-red-300 bg-red-50 text-red-800 hover:bg-red-100'
                        : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-50'
                    }`}
                  >
                    {isRecordingMissing ? (
                      <>
                        <span className="h-2.5 w-2.5 rounded-full bg-red-600 animate-pulse" aria-hidden="true" />
                        <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                        <span>Tap to stop</span>
                      </>
                    ) : (
                      <>
                        <Mic className="h-3.5 w-3.5 text-[#0F766E]" aria-hidden="true" />
                        <span>{missingSpokenText.trim() ? 'Speak again' : 'Tap to speak'}</span>
                      </>
                    )}
                  </button>
                  {missingSpokenText.trim() && !isRecordingMissing && (
                    <button
                      type="button"
                      onClick={() => setMissingSpokenText('')}
                      className="min-h-[44px] px-2 text-xs font-semibold text-slate-600 hover:text-slate-900"
                    >
                      Clear
                    </button>
                  )}
                </div>
                <textarea
                  rows={2}
                  value={missingSpokenText}
                  onChange={(e) => setMissingSpokenText(e.target.value)}
                  disabled={isExtractingMissing}
                  aria-label="Spoken details for review"
                  placeholder={
                    isRecordingMissing
                      ? 'Listening… say your flight, airport, or hotel.'
                      : 'Check what you said here, then tap Fill missing details.'
                  }
                  className="w-full rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#0F766E] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#0F766E]/20"
                />
                <button
                  type="button"
                  disabled={isRecordingMissing || isExtractingMissing || !missingSpokenText.trim()}
                  onClick={() => void runTextExtractionForMissing(missingSpokenText)}
                  className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[#0F766E] px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {isExtractingMissing ? 'Reading details…' : 'Fill missing details'}
                </button>
              </div>
            )}

            {activeMissingInput === 'type' && (
              <div className="space-y-2 rounded-xl border border-slate-200 bg-white p-3">
                <textarea
                  rows={2}
                  value={missingTypedText}
                  onChange={(e) => setMissingTypedText(e.target.value)}
                  disabled={isExtractingMissing}
                  aria-label="Type missing flight or hotel details"
                  placeholder="Type your flight number, arrival airport, or hotel"
                  className="w-full rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#0F766E] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#0F766E]/20"
                />
                <button
                  type="button"
                  disabled={isExtractingMissing || !missingTypedText.trim()}
                  onClick={() => void runTextExtractionForMissing(missingTypedText)}
                  className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[#0F766E] px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {isExtractingMissing ? 'Reading details…' : 'Fill missing details'}
                </button>
              </div>
            )}

            {isExtractingMissing && activeMissingInput === 'upload' && (
              <p className="text-xs font-medium text-[#0F766E]" role="status">
                Reading your booking…
              </p>
            )}

            {missingError && (
              <p className="text-xs font-medium text-red-700" role="alert">
                {missingError}
              </p>
            )}
          </div>
        )}

        {allPreviewUrls.length > 0 && (
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-2.5">
            <div className="flex items-center gap-3">
              <div className="flex shrink-0 gap-2">
                {allPreviewUrls.map((url, idx) => (
                  <img
                    key={`${url}-${idx}`}
                    src={url}
                    alt={combinedAttachmentName || 'Uploaded booking'}
                    className="h-24 w-24 shrink-0 rounded-lg border border-slate-200 bg-white object-contain"
                  />
                ))}
              </div>
              <div className="min-w-0 text-xs text-slate-600">
                <p className="font-semibold text-slate-800">Uploaded booking</p>
                {combinedAttachmentName && (
                  <p className="mt-0.5 break-words">{combinedAttachmentName}</p>
                )}
              </div>
            </div>
          </div>
        )}

        {allPreviewUrls.length === 0 && combinedAttachmentName && (
          <div className="rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-700">
            <span className="font-semibold text-slate-900">Uploaded booking: </span>
            <span>{combinedAttachmentName}</span>
          </div>
        )}

        {visibleBanner && (
          <div
            role="status"
            className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm font-medium text-amber-950"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
            <p>{visibleBanner}</p>
          </div>
        )}

        {hasVisibleNotice && (
          <div
            role="status"
            className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm font-medium text-amber-950"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
            <p>Please fill in the missing detail.</p>
          </div>
        )}

        {draft.source === 'voice' && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="confirm-transcript" className="text-xs font-semibold text-slate-700">
                What you said (editable)
              </label>
              <button
                type="button"
                onClick={onRetryVoice}
                className="inline-flex min-h-[36px] items-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold text-[#0F766E] hover:bg-teal-50"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Say it again</span>
              </button>
            </div>
            <textarea
              id="confirm-transcript"
              rows={2}
              value={transcript}
              onChange={(e) => handleTranscriptChange(e.target.value)}
              placeholder="Type or paste your flight and hotel here"
              className="w-full rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#0F766E] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#0F766E]/20"
            />
          </div>
        )}

        {/* 9D: Show ONLY found Flight + Hotel (and booking ref if matched). Hide all "Not found" fields. */}
        <div className="space-y-3.5">
          {(hasFlightValue || !hasBookingRefValue) && (
            <div className="space-y-1">
              <label htmlFor="confirm-flightNumber" className="text-xs font-semibold text-slate-700">
                Flight
              </label>
              <input
                id="confirm-flightNumber"
                type="text"
                value={fields.flightNumber ?? ''}
                placeholder="Flight number (e.g. BA106)"
                onChange={(e) => handleFieldChange('flightNumber', e.target.value)}
                className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#0F766E] focus:outline-none focus:ring-2 focus:ring-[#0F766E]/20"
              />
            </div>
          )}

          {hasAirportValue && !hasFlightValue && !hasBookingRefValue && (
            <p className="text-xs text-slate-600">
              Arrival airport: <span className="font-semibold text-slate-800">{airportName || airportIata}</span>
            </p>
          )}

          {hasBookingRefValue && (
            <div className="space-y-1">
              <label htmlFor="confirm-bookingReference" className="text-xs font-semibold text-slate-700">
                Booking reference
              </label>
              <input
                id="confirm-bookingReference"
                type="text"
                value={fields.bookingReference ?? ''}
                placeholder="Booking reference"
                onChange={(e) => handleFieldChange('bookingReference', e.target.value)}
                className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#0F766E] focus:outline-none focus:ring-2 focus:ring-[#0F766E]/20"
              />
            </div>
          )}

          <div className="space-y-1">
            <label htmlFor="confirm-hotelName" className="text-xs font-semibold text-slate-700">
              Where you&apos;re staying
            </label>
            <input
              id="confirm-hotelName"
              type="text"
              value={fields.hotelName ?? ''}
              placeholder="Where you're staying"
              onChange={(e) => handleFieldChange('hotelName', e.target.value)}
              className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#0F766E] focus:outline-none focus:ring-2 focus:ring-[#0F766E]/20"
            />
          </div>
        </div>

        <div className="pt-2">
          <button
            type="submit"
            disabled={isExtractingMissing || isRecordingMissing}
            className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-[#0F766E] px-5 py-3 text-base font-semibold text-white hover:bg-teal-800 disabled:cursor-not-allowed disabled:opacity-60"
          >
            <Check className="h-4 w-4" aria-hidden="true" />
            <span>Confirm</span>
          </button>
        </div>
      </form>
    </section>
  );
};
