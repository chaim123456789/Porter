import type { ExtractedBooking, FlightLookupResult } from '../types';
import { initFirebase } from '../firebase';
import {
  classifyFirebaseError,
  extractFrontPageInputWithFirebase,
  extractTripWithFirebase,
  lookupFlightArrivalWithFirebase,
  transcribeAudioWithFirebase,
  type FrontPageExtractedFields,
} from '../engine/firebaseEngine';
import { blobToBase64, EMPTY_EXTRACTED_BOOKING } from './parseInput';

export { blobToBase64, EMPTY_EXTRACTED_BOOKING, type FrontPageExtractedFields };

export interface UploadExtractionOutcome {
  extracted: ExtractedBooking;
  errorReason: string | null;
  isAppCheckError: boolean;
}

export async function extractFrontPageDetails(
  inputText: string
): Promise<FrontPageExtractedFields> {
  return extractFrontPageInputWithFirebase(inputText);
}

export interface PreparedUploadFiles {
  usedFiles: File[];
  tooManyFilesNotice: string | null;
  error: string | null;
  previewImageUrls: string[];
  attachmentNames: string[];
  inlineDataList: Array<{ mimeType: string; data: string }>;
}

export async function prepareUploadFiles(
  files: File[],
  options?: { readBase64?: boolean }
): Promise<PreparedUploadFiles> {
  const tooManyFilesNotice = files.length > 2 ? 'Only 2 files at a time.' : null;
  const usedFiles = files.slice(0, 2);

  for (const file of usedFiles) {
    const mimeType = file.type || 'application/octet-stream';
    if (!mimeType.startsWith('image/') && mimeType !== 'application/pdf') {
      return {
        usedFiles: [],
        tooManyFilesNotice: null,
        error: 'Please choose a photo, screenshot, or PDF booking.',
        previewImageUrls: [],
        attachmentNames: [],
        inlineDataList: [],
      };
    }
    if (file.size > 10 * 1024 * 1024) {
      return {
        usedFiles: [],
        tooManyFilesNotice: null,
        error: 'That image or PDF is too large. Please choose one under 10 MB.',
        previewImageUrls: [],
        attachmentNames: [],
        inlineDataList: [],
      };
    }
  }

  const previewImageUrls: string[] = [];
  const attachmentNames: string[] = [];
  const inlineDataList: Array<{ mimeType: string; data: string }> = [];

  for (const file of usedFiles) {
    const mimeType = file.type || 'application/octet-stream';
    attachmentNames.push(file.name || 'Booking confirmation');
    if (mimeType.startsWith('image/')) {
      previewImageUrls.push(URL.createObjectURL(file));
    }
    if (options?.readBase64 !== false) {
      const data = await blobToBase64(file);
      inlineDataList.push({ mimeType, data });
    }
  }

  return {
    usedFiles,
    tooManyFilesNotice,
    error: null,
    previewImageUrls,
    attachmentNames,
    inlineDataList,
  };
}

export async function extractTripDetails(params: {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  inlineDataList?: Array<{ mimeType: string; data: string }>;
}): Promise<ExtractedBooking> {
  const fb = await initFirebase();
  if (!fb.ai || !fb.isFirebaseConfigured) {
    throw new Error("AI isn't configured");
  }
  return extractTripWithFirebase(params);
}

export async function extractBookingUploadSafe(params: {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  inlineDataList?: Array<{ mimeType: string; data: string }>;
}): Promise<UploadExtractionOutcome> {
  const fb = await initFirebase();
  if (!fb.ai || !fb.isFirebaseConfigured) {
    return {
      extracted: { ...EMPTY_EXTRACTED_BOOKING },
      errorReason: "AI isn't configured",
      isAppCheckError: false,
    };
  }
  try {
    const extracted = await extractTripWithFirebase(params);
    return {
      extracted,
      errorReason: null,
      isAppCheckError: false,
    };
  } catch (err) {
    console.error('Upload booking extraction failed:', err);
    const classified = classifyFirebaseError(err, fb.appCheckState);
    return {
      extracted: { ...EMPTY_EXTRACTED_BOOKING },
      errorReason: classified.message,
      isAppCheckError: classified.isAppCheck,
    };
  }
}

export async function lookupFlightArrival(
  flightNumber: string,
  flightDate?: string | null
): Promise<FlightLookupResult> {
  const fb = await initFirebase();
  if (!fb.ai || !fb.isFirebaseConfigured) {
    return {
      found: false,
      airportIata: null,
      airportName: null,
      airportCountry: null,
      landingLocalISO: null,
    };
  }
  return lookupFlightArrivalWithFirebase(flightNumber, flightDate);
}

export async function transcribeAudioRecording(
  audioBase64: string,
  mimeType: string
): Promise<string> {
  const fb = await initFirebase();
  if (!fb.ai || !fb.isFirebaseConfigured) {
    throw new Error("AI isn't configured");
  }
  return transcribeAudioWithFirebase(audioBase64, mimeType);
}
